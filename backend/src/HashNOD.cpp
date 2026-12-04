#include "HashNOD.h"

#include <cctype>
#include <cstdio>
#include <cstring>

#include "nod.h"
#include "rc_consoles.h"
#include "rc_hash.h"

namespace
{
constexpr uint8_t kWiiMagic[4] = {0x5D, 0x1C, 0x9E, 0xA3};
constexpr uint8_t kGcnMagic[4] = {0xC2, 0x33, 0x9F, 0x3D};

struct NodFileHandle
{
	NodHandle *disc = nullptr;
	int64_t pos = 0;
};

/* Pre-opened handle handoff so we only call nod_disc_open() once per file */
NodHandle *g_preopened_disc = nullptr;

NodDiscOptions make_default_options()
{
	NodDiscOptions opts;
	std::memset(&opts, 0, sizeof(opts));
	/* Preserve original disc encryption state so rcheevos hashes match Dolphin / Redump */
	opts.partition_encryption = NOD_PARTITION_ENCRYPTION_ORIGINAL;
	opts.preloader_threads = 0;
	return opts;
}

void *nod_filereader_open(const char *path_utf8)
{
	if (!path_utf8 || path_utf8[0] == '\0')
		return nullptr;

	NodHandle *disc = nullptr;
	if (g_preopened_disc)
	{
		disc = g_preopened_disc;
		g_preopened_disc = nullptr;
		nod_seek(disc, 0, 0);
	}
	else
	{
		NodDiscOptions opts = make_default_options();
		if (nod_disc_open(path_utf8, &opts, &disc) != NOD_RESULT_OK || !disc)
			return nullptr;
	}

	auto *handle = new NodFileHandle();
	handle->disc = disc;
	handle->pos = 0;
	return handle;
}

void nod_filereader_seek(void *file_handle, int64_t offset, int origin)
{
	auto *handle = static_cast<NodFileHandle *>(file_handle);
	if (!handle || !handle->disc)
		return;

	int32_t whence = 0;
	switch (origin)
	{
	case SEEK_SET:
		if (offset < 0)
			return;
		whence = 0;
		break;
	case SEEK_CUR:
		whence = 1;
		break;
	case SEEK_END:
		whence = 2;
		break;
	default:
		return;
	}

	int64_t new_pos = nod_seek(handle->disc, offset, whence);
	if (new_pos >= 0)
		handle->pos = new_pos;
}

int64_t nod_filereader_tell(void *file_handle)
{
	auto *handle = static_cast<NodFileHandle *>(file_handle);
	if (!handle)
		return 0;
	return handle->pos;
}

size_t nod_filereader_read(void *file_handle, void *buffer, size_t requested_bytes)
{
	auto *handle = static_cast<NodFileHandle *>(file_handle);
	if (!handle || !handle->disc || !buffer || requested_bytes == 0)
		return 0;

	/* nod_read may return short reads across block boundaries; loop until filled or EOF/error */
	auto *dst = static_cast<uint8_t *>(buffer);
	size_t total = 0;
	while (total < requested_bytes)
	{
		int64_t n = nod_read(handle->disc, dst + total, requested_bytes - total);
		if (n <= 0)
			break;
		total += static_cast<size_t>(n);
		handle->pos += n;
	}
	return total;
}

void nod_filereader_close(void *file_handle)
{
	auto *handle = static_cast<NodFileHandle *>(file_handle);
	if (!handle)
		return;
	if (handle->disc)
		nod_free(handle->disc);
	delete handle;
}
} // namespace

std::string hash_nod_file(const char *path, uint32_t console_id)
{
	if (!path || path[0] == '\0')
		return {};

	NodDiscOptions opts = make_default_options();
	NodHandle *disc = nullptr;
	if (nod_disc_open(path, &opts, &disc) != NOD_RESULT_OK || !disc)
		return {};

	uint32_t target_console = console_id;
	if (target_console == 0)
	{
		NodDiscHeader hdr;
		std::memset(&hdr, 0, sizeof(hdr));
		if (nod_disc_header(disc, &hdr) == NOD_RESULT_OK)
		{
			if (std::memcmp(hdr.wii_magic, kWiiMagic, sizeof(kWiiMagic)) == 0)
				target_console = RC_CONSOLE_WII;
			else if (std::memcmp(hdr.gcn_magic, kGcnMagic, sizeof(kGcnMagic)) == 0)
				target_console = RC_CONSOLE_GAMECUBE;
		}
	}

	if (target_console != RC_CONSOLE_GAMECUBE && target_console != RC_CONSOLE_WII)
	{
		nod_free(disc);
		return {};
	}

	g_preopened_disc = disc;

	rc_hash_iterator_t iterator;
	rc_hash_initialize_iterator(&iterator, path, nullptr, 0);
	std::memset(&iterator.callbacks.filereader, 0, sizeof(iterator.callbacks.filereader));
	iterator.callbacks.filereader.open = nod_filereader_open;
	iterator.callbacks.filereader.seek = nod_filereader_seek;
	iterator.callbacks.filereader.tell = nod_filereader_tell;
	iterator.callbacks.filereader.read = nod_filereader_read;
	iterator.callbacks.filereader.close = nod_filereader_close;

	char buf[33] = {0};
	int ok = rc_hash_generate(buf, target_console, &iterator);
	rc_hash_destroy_iterator(&iterator);

	/* Release if rcheevos returned early without invoking open() */
	if (g_preopened_disc)
	{
		nod_free(g_preopened_disc);
		g_preopened_disc = nullptr;
	}

	if (!ok || buf[0] == '\0')
		return {};

	std::string out(buf);
	for (auto &c : out)
		c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return (out.size() == 32) ? out : std::string{};
}
