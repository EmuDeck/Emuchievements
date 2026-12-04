#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <string>
#include <unordered_set>
#include <vector>

#include "HashCHD.h"
#include "HashCSO.h"
#include "HashNOD.h"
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

std::vector<std::string> hash_nod_format(const std::filesystem::path &path, uint32_t console_id)
{
	std::string h = hash_nod_file(path.c_str(), console_id);
	if (!h.empty())
		return {std::move(h)};
	return {};
}

bool is_nod_container_ext(const std::string &ext)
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

	/* M3U playlists pointing to formats that rcheevos cannot open natively (NOD containers, CSO, GCM) */
	if (ext == ".m3u")
	{
		std::filesystem::path first_disc = resolve_first_m3u_entry(path);
		std::error_code ec;
		if (!first_disc.empty() && std::filesystem::is_regular_file(first_disc, ec))
		{
			const std::string first_ext = get_extension_lower(first_disc);
			if (is_nod_container_ext(first_ext) || first_ext == ".cso" || first_ext == ".gcm")
				return hash_path(first_disc, console_id, depth + 1);
		}
	}

	/* PSP CISO v1 compressed ISO */
	if (ext == ".cso")
	{
		return hash_with_rcheevos(path, console_id > 0 ? console_id : static_cast<uint32_t>(RC_CONSOLE_PSP));
	}

	/* Raw GameCube disc image (.gcm) - hash natively via rcheevos first, fallback to nod */
	if (ext == ".gcm")
	{
		auto native = hash_with_rcheevos(path, console_id > 0 ? console_id : static_cast<uint32_t>(RC_CONSOLE_GAMECUBE));
		if (!native.empty())
			return native;
		return hash_nod_format(path, console_id);
	}

	/* Compressed/container GameCube & Wii formats (.rvz, .wia, .gcz, .wbfs, .ciso) via nod */
	if (is_nod_container_ext(ext))
	{
		return hash_nod_format(path, console_id);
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
