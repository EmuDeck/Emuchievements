#include "util.h"

#include <archive.h>
#include <archive_entry.h>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <unordered_set>

namespace
{
std::string to_lower_ext(const std::filesystem::path &p)
{
	std::string ext = p.extension().string();
	for (auto &c : ext)
		c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return ext;
}

bool is_safe_relative_path(const std::filesystem::path &rel)
{
	if (rel.empty() || rel.is_absolute())
		return false;
	for (const auto &part : rel)
	{
		if (part == "..")
			return false;
	}
	return true;
}

int copy_data(struct archive *ar, struct archive *aw)
{
	int r;
	const void *buff;
	size_t size;
	la_int64_t offset;

	for (;;)
	{
		r = archive_read_data_block(ar, &buff, &size, &offset);
		if (r == ARCHIVE_EOF)
			return ARCHIVE_OK;
		if (r < ARCHIVE_OK)
			return r;
		r = archive_write_data_block(aw, buff, size, offset);
		if (r < ARCHIVE_OK)
		{
			fprintf(stderr, "%s\n", archive_error_string(aw));
			return r;
		}
	}
}

std::filesystem::path select_primary_file(const std::vector<std::filesystem::path> &files)
{
	static const std::unordered_set<std::string> disc_descriptors = {
		".m3u", ".cue", ".gdi"
	};
	static const std::unordered_set<std::string> sidecars = {
		".txt", ".nfo", ".diz", ".url", ".pdf", ".md",
		".jpg", ".jpeg", ".png", ".bmp", ".gif",
		".srm", ".sav", ".ips", ".bps", ".ups"
	};

	for (const auto &f : files)
	{
		if (disc_descriptors.count(to_lower_ext(f)))
			return f;
	}

	std::filesystem::path best_non_sidecar;
	uintmax_t best_non_sidecar_size = 0;
	bool has_non_sidecar = false;

	std::filesystem::path best_any;
	uintmax_t best_any_size = 0;
	bool has_any = false;

	std::error_code ec;
	for (const auto &f : files)
	{
		if (!std::filesystem::is_regular_file(f, ec))
			continue;

		const uintmax_t sz = std::filesystem::file_size(f, ec);
		if (ec)
			continue;

		if (!has_any || sz > best_any_size)
		{
			best_any = f;
			best_any_size = sz;
			has_any = true;
		}

		if (!sidecars.count(to_lower_ext(f)))
		{
			if (!has_non_sidecar || sz > best_non_sidecar_size)
			{
				best_non_sidecar = f;
				best_non_sidecar_size = sz;
				has_non_sidecar = true;
			}
		}
	}

	if (has_non_sidecar)
		return best_non_sidecar;
	if (has_any)
		return best_any;
	return {};
}
} // namespace

util::ExtractedArchive util::extract(const std::string &archivePath)
{
	ExtractedArchive result;
	char template_path[] = "/tmp/tmpdir.XXXXXX";
	char *dir = mkdtemp(template_path);
	if (!dir)
		return result;

	result.temp_dir = std::filesystem::path(dir);

	struct archive *a = archive_read_new();
	struct archive *ext = archive_write_disk_new();
	if (!a || !ext)
	{
		if (a) archive_read_free(a);
		if (ext) archive_write_free(ext);
		return result;
	}

	int flags = ARCHIVE_EXTRACT_TIME | ARCHIVE_EXTRACT_PERM | ARCHIVE_EXTRACT_FFLAGS;
	archive_read_support_filter_all(a);
	archive_read_support_format_all(a);
	archive_write_disk_set_options(ext, flags);
	archive_write_disk_set_standard_lookup(ext);

	bool failed = false;
	std::vector<std::filesystem::path> extracted_files;

	if (archive_read_open_filename(a, archivePath.c_str(), 10240) != ARCHIVE_OK)
	{
		failed = true;
	}

	if (!failed)
	{
		struct archive_entry *entry = nullptr;
		for (;;)
		{
			int r = archive_read_next_header(a, &entry);
			if (r == ARCHIVE_EOF)
				break;
			if (r < ARCHIVE_OK)
				fprintf(stderr, "%s\n", archive_error_string(a));
			if (r < ARCHIVE_WARN)
			{
				failed = true;
				break;
			}

			const char *raw_name = archive_entry_pathname(entry);
			if (!raw_name || raw_name[0] == '\0')
				continue;

			std::filesystem::path rel_path = std::filesystem::path(raw_name).lexically_normal();
			if (!is_safe_relative_path(rel_path))
				continue;

			std::filesystem::path full_path = result.temp_dir / rel_path;
			archive_entry_set_pathname(entry, full_path.c_str());

			r = archive_write_header(ext, entry);
			if (r < ARCHIVE_OK)
			{
				fprintf(stderr, "%s\n", archive_error_string(ext));
			}
			else if (archive_entry_size(entry) > 0)
			{
				r = copy_data(a, ext);
				if (r < ARCHIVE_OK)
					fprintf(stderr, "%s\n", archive_error_string(a));
				if (r < ARCHIVE_WARN)
				{
					failed = true;
					break;
				}
			}

			r = archive_write_finish_entry(ext);
			if (r < ARCHIVE_OK)
				fprintf(stderr, "%s\n", archive_error_string(ext));
			if (r < ARCHIVE_WARN)
			{
				failed = true;
				break;
			}

			if (archive_entry_filetype(entry) == AE_IFREG)
				extracted_files.push_back(full_path);
		}
	}

	archive_read_close(a);
	archive_read_free(a);
	archive_write_close(ext);
	archive_write_free(ext);

	if (!failed)
	{
		result.primary_file = select_primary_file(extracted_files);
		result.ok = !result.primary_file.empty();
	}

	return result;
}

std::vector<std::string> util::list_entries(const std::string &archivePath, bool &ok)
{
	std::vector<std::string> entries;
	ok = false;

	struct archive *a = archive_read_new();
	if (!a)
		return entries;

	archive_read_support_filter_all(a);
	archive_read_support_format_all(a);

	if (archive_read_open_filename(a, archivePath.c_str(), 10240) != ARCHIVE_OK)
	{
		archive_read_free(a);
		return entries;
	}

	struct archive_entry *entry = nullptr;
	bool failed = false;
	for (;;)
	{
		int r = archive_read_next_header(a, &entry);
		if (r == ARCHIVE_EOF)
			break;
		if (r < ARCHIVE_OK)
			fprintf(stderr, "%s\n", archive_error_string(a));
		if (r < ARCHIVE_WARN)
		{
			failed = true;
			break;
		}

		if (archive_entry_filetype(entry) == AE_IFDIR)
			continue;

		const char *pathname = archive_entry_pathname(entry);
		if (!pathname || pathname[0] == '\0')
			continue;

		std::string name(pathname);
		if (name.back() == '/' || name.back() == '\\')
			continue;

		entries.push_back(std::move(name));
	}

	archive_read_close(a);
	archive_read_free(a);

	ok = !failed;
	return entries;
}
