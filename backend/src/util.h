#pragma once

#include <cstddef>
#include <filesystem>
#include <string>
#include <vector>

namespace util
{
	struct ExtractedArchive
	{
		std::filesystem::path temp_dir;
		std::filesystem::path primary_file;
		bool ok = false;
	};

	ExtractedArchive extract(const std::string &archivePath);
	std::vector<std::string> list_entries(const std::string &archivePath, bool &ok);
} // namespace util
