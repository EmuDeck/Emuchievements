#include <algorithm>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <poll.h>
#include <regex>
#include <set>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <unordered_set>
#include <vector>

#include "HashCHD.h"
#include "HashCSO.h"
#include "rc_consoles.h"
#include "rc_hash.h"
#include "rc_hash_internal.h"
#include "util.h"

namespace
{
std::string to_lower(std::string s)
{
	for (auto &c : s)
		c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return s;
}

std::string get_extension_lower(const std::filesystem::path &path)
{
	return to_lower(path.extension().string());
}

struct DispatchedTrack
{
	rc_hash_cdreader_t reader;
	void *inner = nullptr;
};

void *dispatch_open_track_iterator(const char *path, uint32_t track, const rc_hash_iterator_t *iterator)
{
	if (!path)
		return nullptr;

	rc_hash_cdreader_t reader;
	memset(&reader, 0, sizeof(reader));

	const std::string ext = get_extension_lower(std::filesystem::path(path));
	if (ext == ".chd")
	{
		rc_hash_get_chd_cdreader(&reader);
	}
	else if (ext == ".cso")
	{
		rc_hash_get_cso_cdreader(&reader);
	}
	else
	{
		rc_hash_get_default_cdreader(&reader);
	}

	void *inner = nullptr;
	if (reader.open_track_iterator)
		inner = reader.open_track_iterator(path, track, iterator);
	else if (reader.open_track)
		inner = reader.open_track(path, track);

	if (!inner)
		return nullptr;

	auto *wrapped = new DispatchedTrack();
	wrapped->reader = reader;
	wrapped->inner = inner;
	return wrapped;
}

size_t dispatch_read_sector(void *track_handle, uint32_t sector, void *buffer, size_t requested_bytes)
{
	auto *wrapped = static_cast<DispatchedTrack *>(track_handle);
	if (!wrapped || !wrapped->reader.read_sector)
		return 0;
	return wrapped->reader.read_sector(wrapped->inner, sector, buffer, requested_bytes);
}

uint32_t dispatch_first_track_sector(void *track_handle)
{
	auto *wrapped = static_cast<DispatchedTrack *>(track_handle);
	if (!wrapped || !wrapped->reader.first_track_sector)
		return 0;
	return wrapped->reader.first_track_sector(wrapped->inner);
}

void dispatch_close_track(void *track_handle)
{
	auto *wrapped = static_cast<DispatchedTrack *>(track_handle);
	if (!wrapped)
		return;
	if (wrapped->reader.close_track && wrapped->inner)
		wrapped->reader.close_track(wrapped->inner);
	delete wrapped;
}

void init_dispatch_cdreader(rc_hash_iterator_t &iterator)
{
	memset(&iterator.callbacks.cdreader, 0, sizeof(iterator.callbacks.cdreader));
	iterator.callbacks.cdreader.open_track_iterator = dispatch_open_track_iterator;
	iterator.callbacks.cdreader.read_sector = dispatch_read_sector;
	iterator.callbacks.cdreader.first_track_sector = dispatch_first_track_sector;
	iterator.callbacks.cdreader.close_track = dispatch_close_track;
}

void add_unique_hash(std::vector<std::string> &out, std::unordered_set<std::string> &seen, const char *raw)
{
	if (!raw || raw[0] == '\0')
		return;
	std::string h = to_lower(std::string(raw));
	if (h.size() == 32 && seen.insert(h).second)
		out.push_back(std::move(h));
}

std::vector<std::string> hash_with_rcheevos(const std::filesystem::path &path, uint32_t console_id)
{
	std::vector<std::string> hashes;
	std::unordered_set<std::string> seen;

	rc_hash_iterator_t iterator;
	rc_hash_initialize_iterator(&iterator, path.c_str(), nullptr, 0);
	init_dispatch_cdreader(iterator);

	char buf[33] = {0};
	if (console_id > 0)
	{
		if (rc_hash_generate(buf, console_id, &iterator))
			add_unique_hash(hashes, seen, buf);
	}
	else
	{
		while (rc_hash_iterate(buf, &iterator))
		{
			add_unique_hash(hashes, seen, buf);
			buf[0] = '\0';
		}
	}

	rc_hash_destroy_iterator(&iterator);
	return hashes;
}

bool run_command_capture(const std::vector<std::string> &args, std::string &output, int &exit_code, int timeout_ms = 25000)
{
	output.clear();
	exit_code = -1;
	if (args.empty())
		return false;

	int pipefd[2];
	if (pipe(pipefd) != 0)
		return false;

	pid_t pid = fork();
	if (pid < 0)
	{
		close(pipefd[0]);
		close(pipefd[1]);
		return false;
	}

	if (pid == 0)
	{
		setpgid(0, 0);
		close(pipefd[0]);
		dup2(pipefd[1], STDOUT_FILENO);
		close(pipefd[1]);

		int devnull = open("/dev/null", O_WRONLY);
		if (devnull >= 0)
		{
			dup2(devnull, STDERR_FILENO);
			close(devnull);
		}

		std::vector<char *> argv;
		argv.reserve(args.size() + 1);
		for (const auto &a : args)
			argv.push_back(const_cast<char *>(a.c_str()));
		argv.push_back(nullptr);

		execvp(argv[0], argv.data());
		_exit(127);
	}

	close(pipefd[1]);
	int flags = fcntl(pipefd[0], F_GETFL, 0);
	if (flags >= 0)
		fcntl(pipefd[0], F_SETFL, flags | O_NONBLOCK);

	auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
	bool timed_out = false;
	char buf[512];

	for (;;)
	{
		auto now = std::chrono::steady_clock::now();
		if (now >= deadline)
		{
			timed_out = true;
			break;
		}
		int remaining = static_cast<int>(
			std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count()
		);
		struct pollfd pfd;
		pfd.fd = pipefd[0];
		pfd.events = POLLIN;
		pfd.revents = 0;

		int pr = poll(&pfd, 1, std::max(1, remaining));
		if (pr == 0)
		{
			timed_out = true;
			break;
		}
		if (pr < 0)
		{
			if (errno == EINTR)
				continue;
			break;
		}

		if (pfd.revents & (POLLIN | POLLHUP))
		{
			ssize_t n = read(pipefd[0], buf, sizeof(buf));
			if (n > 0)
			{
				output.append(buf, static_cast<size_t>(n));
			}
			else if (n == 0)
			{
				break;
			}
			else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
			{
				break;
			}
		}
		else if (pfd.revents & (POLLERR | POLLNVAL))
		{
			break;
		}
	}

	close(pipefd[0]);

	if (timed_out)
	{
		/* Terminate the child process group (including flatpak/dolphin-tool) */
		kill(-pid, SIGKILL);
		kill(pid, SIGKILL);
		int status = 0;
		waitpid(pid, &status, 0);
		return false;
	}

	int status = 0;
	if (waitpid(pid, &status, 0) < 0)
		return false;

	if (WIFEXITED(status))
	{
		exit_code = WEXITSTATUS(status);
		return true;
	}
	return false;
}

std::string find_executable_in_path(const std::string &name)
{
	const char *path_env = getenv("PATH");
	if (!path_env)
		return "";

	std::string paths(path_env);
	size_t start = 0;
	while (start <= paths.size())
	{
		size_t end = paths.find(':', start);
		std::string dir = (end == std::string::npos) ? paths.substr(start) : paths.substr(start, end - start);
		if (!dir.empty())
		{
			std::filesystem::path candidate = std::filesystem::path(dir) / name;
			if (access(candidate.c_str(), X_OK) == 0)
				return candidate.string();
		}
		if (end == std::string::npos)
			break;
		start = end + 1;
	}
	return "";
}

std::string find_flatpak_binary()
{
	static const char *candidates[] = {
		"/usr/bin/flatpak",
		"/usr/local/bin/flatpak",
		"/run/host/usr/bin/flatpak",
		nullptr
	};
	for (int i = 0; candidates[i]; ++i)
	{
		if (access(candidates[i], X_OK) == 0)
			return candidates[i];
	}
	return find_executable_in_path("flatpak");
}

std::vector<std::string> build_dolphin_tool_prefix()
{
	/* Prefer native dolphin-tool if available */
	static const char *native_candidates[] = {
		"/usr/bin/dolphin-tool",
		"/usr/local/bin/dolphin-tool",
		nullptr
	};
	for (int i = 0; native_candidates[i]; ++i)
	{
		if (access(native_candidates[i], X_OK) == 0)
			return {native_candidates[i]};
	}

	std::string path_tool = find_executable_in_path("dolphin-tool");
	if (!path_tool.empty())
		return {path_tool};

	/* Fall back to Dolphin / PrimeHack Flatpak */
	std::string flatpak = find_flatpak_binary();
	if (flatpak.empty())
		return {};

	static const char *app_ids[] = {
		"org.DolphinEmu.dolphin-emu",
		"io.github.shiiion.primehack",
		nullptr
	};
	for (int i = 0; app_ids[i]; ++i)
	{
		std::string out;
		int code = -1;
		if (run_command_capture({flatpak, "info", app_ids[i]}, out, code, 10000) && code == 0)
		{
			return {flatpak, "run", "--filesystem=host", "--command=dolphin-tool", app_ids[i]};
		}
	}

	return {};
}

std::string hash_dolphin_format(const std::filesystem::path &path)
{
	auto cmd = build_dolphin_tool_prefix();
	if (cmd.empty())
		return "";

	cmd.push_back("verify");
	cmd.push_back("-a");
	cmd.push_back("rchash");
	cmd.push_back("-i");
	cmd.push_back(path.string());

	std::string output;
	int exit_code = -1;
	/* Wii RVZ discs run Dolphin's full-disc VolumeVerifier before rchash (~30-90s on SD cards) */
	if (!run_command_capture(cmd, output, exit_code, 240000))
		return "";

	static const std::regex hash_regex("[0-9a-fA-F]{32}");
	std::smatch match;
	if (std::regex_search(output, match, hash_regex))
		return to_lower(match[0].str());

	return "";
}

bool is_dolphin_compressed_ext(const std::string &ext)
{
	return ext == ".rvz" || ext == ".gcz" || ext == ".wbfs" || ext == ".wia" || ext == ".ciso";
}

std::filesystem::path resolve_first_m3u_entry(const std::filesystem::path &m3u_path)
{
	std::ifstream file(m3u_path);
	if (!file.is_open())
		return {};

	std::string line;
	while (std::getline(file, line))
	{
		/* Trim leading/trailing whitespace and CR */
		size_t first = 0;
		while (first < line.size() && std::isspace(static_cast<unsigned char>(line[first])))
			++first;
		size_t last = line.size();
		while (last > first && std::isspace(static_cast<unsigned char>(line[last - 1])))
			--last;

		if (first == last || line[first] == '#')
			continue;

		std::filesystem::path entry(line.substr(first, last - first));
		if (entry.is_relative())
			entry = m3u_path.parent_path() / entry;
		return entry;
	}
	return {};
}

struct TempDirGuard
{
	std::filesystem::path dir;
	~TempDirGuard()
	{
		if (!dir.empty())
		{
			std::error_code ec;
			std::filesystem::remove_all(dir, ec);
		}
	}
};

std::vector<std::string> hash_path(const std::filesystem::path &path, uint32_t console_id, int depth = 0)
{
	if (depth > 2)
		return {};

	const std::string ext = get_extension_lower(path);

	/* Archive containers - extract primary ROM unless caller explicitly asked for Arcade */
	if ((ext == ".zip" || ext == ".7z") && console_id != RC_CONSOLE_ARCADE)
	{
		auto extracted = util::extract(path.string());
		TempDirGuard guard{extracted.temp_dir};
		if (extracted.ok && std::filesystem::is_regular_file(extracted.primary_file))
			return hash_path(extracted.primary_file, console_id, depth + 1);
		return hash_with_rcheevos(path, console_id);
	}

	/* M3U playlists pointing to formats that rcheevos cannot open natively (Dolphin compressed, CSO, GCM) */
	if (ext == ".m3u")
	{
		std::filesystem::path first_disc = resolve_first_m3u_entry(path);
		std::error_code ec;
		if (!first_disc.empty() && std::filesystem::is_regular_file(first_disc, ec))
		{
			const std::string first_ext = get_extension_lower(first_disc);
			if (is_dolphin_compressed_ext(first_ext) || first_ext == ".cso" || first_ext == ".gcm")
				return hash_path(first_disc, console_id, depth + 1);
		}
	}

	/* PSP CISO v1 compressed ISO */
	if (ext == ".cso")
	{
		return hash_with_rcheevos(path, console_id > 0 ? console_id : static_cast<uint32_t>(RC_CONSOLE_PSP));
	}

	/* Raw GameCube disc image (.gcm) - hash natively via rcheevos first, fallback to dolphin-tool */
	if (ext == ".gcm")
	{
		auto native = hash_with_rcheevos(path, console_id > 0 ? console_id : static_cast<uint32_t>(RC_CONSOLE_GAMECUBE));
		if (!native.empty())
			return native;
		std::string dolphin_hash = hash_dolphin_format(path);
		if (!dolphin_hash.empty())
			return {dolphin_hash};
		return {};
	}

	/* Dolphin compressed formats */
	if (is_dolphin_compressed_ext(ext))
	{
		std::string dolphin_hash = hash_dolphin_format(path);
		if (!dolphin_hash.empty())
			return {dolphin_hash};
		return {};
	}

	/* All other formats handled directly by rcheevos (including .chd, .iso, .cue, .gdi, .m3u, .pbp, .wad, .neo, carts) */
	return hash_with_rcheevos(path, console_id);
}

void print_supported_extensions()
{
	std::set<std::string> exts;

	/* Pull every extension registered in rcheevos dynamically */
	size_t num_handlers = 0;
	const rc_hash_iterator_ext_handler_entry_t *handlers = rc_hash_get_iterator_ext_handlers(&num_handlers);
	for (size_t i = 0; i < num_handlers; ++i)
	{
		if (handlers[i].ext[0] != '\0')
			exts.insert(to_lower(handlers[i].ext));
	}

	/* Add whole-file console extensions (handled by rcheevos fallback) and extra containers */
	static const char *extra_exts[] = {
		"32x", "a52", "cdi", "ciso", "cso", "dmg", "dump", "ecm",
		"gcm", "gcz", "gen", "gz", "img", "int", "mdf", "mds", "mrg",
		"ngp", "pc2", "prx", "rvz", "smd", "swx", "unf", "unif",
		"vec", "wbfs", "wia", "ws",
		nullptr
	};
	for (int i = 0; extra_exts[i]; ++i)
		exts.insert(extra_exts[i]);

	for (const auto &ext : exts)
		std::cout << ext << '\n';
}
} // namespace

int main(int argc, char **argv)
{
	if (argc == 2 && std::string(argv[1]) == "--extensions")
	{
		print_supported_extensions();
		return 0;
	}

	if (argc == 3 && std::string(argv[1]) == "--list")
	{
		bool ok = false;
		auto entries = util::list_entries(argv[2], ok);
		if (!ok)
			return 1;
		for (const auto &entry : entries)
			std::cout << entry << '\n';
		return 0;
	}

	uint32_t console_id = 0;
	int path_arg_idx = 1;

	if (argc == 4 && std::string(argv[1]) == "--console")
	{
		char *endptr = nullptr;
		unsigned long parsed = std::strtoul(argv[2], &endptr, 10);
		if (!endptr || *endptr != '\0')
			return 1;
		console_id = static_cast<uint32_t>(parsed);
		path_arg_idx = 3;
	}
	else if (argc != 2)
	{
		return 1;
	}

	std::filesystem::path path(argv[path_arg_idx]);
	auto hashes = hash_path(path, console_id);
	for (const auto &h : hashes)
		std::cout << h << '\n';

	return 0;
}
