//
// Created by witherking25 on 1/10/23.
//

#include <cstddef>
#include <filesystem>
#include <string>
#include <vector>

#pragma once

namespace util
{
	std::filesystem::path unzip(const std::string &zipPath);
	std::filesystem::path extract(const std::string &zipPath);
	std::vector<std::string> list_entries(const std::string &archivePath, bool &ok);
} // util