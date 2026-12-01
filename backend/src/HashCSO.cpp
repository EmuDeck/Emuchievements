/*
 * Custom rc_hash_cdreader for PSP CISO v1 (.cso) compressed disc images.
 * Decompresses only the requested 2048-byte ISO sectors on demand using miniz
 * (already statically built by libchdr), avoiding any temporary extraction to disk.
 */

#include "HashCSO.h"

#include <rc_hash.h>
#include <rc_hash_internal.h>
#include <miniz.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

namespace
{
constexpr uint32_t CSO_SECTOR_SIZE = 2048;
constexpr uint32_t CSO_HEADER_SIZE = 24;
constexpr uint32_t CSO_MAX_FRAME_SIZE = 16u * 1024u * 1024u;
constexpr uint64_t CSO_MAX_IMAGE_SIZE = 16ull * 1024ull * 1024ull * 1024ull;

struct cso_track_handle_t
{
	FILE* file = nullptr;
	uint64_t file_size = 0;
	uint64_t total_bytes = 0;
	uint32_t frame_size = CSO_SECTOR_SIZE;
	uint32_t block_shift = 0;
	uint32_t index_shift = 0;
	uint32_t num_frames = 0;
	uint32_t num_sectors = 0;
	std::vector<uint32_t> index;
	std::vector<uint8_t> read_buf;
	std::vector<uint8_t> frame_buf;
	uint32_t cached_frame = UINT32_MAX;
};

uint32_t read_le32(const uint8_t* p)
{
	return (uint32_t)p[0] |
	       ((uint32_t)p[1] << 8) |
	       ((uint32_t)p[2] << 16) |
	       ((uint32_t)p[3] << 24);
}

uint64_t read_le64(const uint8_t* p)
{
	return (uint64_t)read_le32(p) | ((uint64_t)read_le32(p + 4) << 32);
}

bool seek_file(FILE* f, uint64_t offset)
{
#ifdef _WIN32
	return _fseeki64(f, static_cast<int64_t>(offset), SEEK_SET) == 0;
#else
	return fseeko(f, static_cast<off_t>(offset), SEEK_SET) == 0;
#endif
}

int64_t tell_file(FILE* f)
{
#ifdef _WIN32
	return _ftelli64(f);
#else
	return static_cast<int64_t>(ftello(f));
#endif
}

bool load_cso_frame(cso_track_handle_t* handle, uint32_t frame)
{
	if (frame >= handle->num_frames)
		return false;

	if (handle->cached_frame == frame)
		return true;

	const uint32_t raw_idx = handle->index[frame];
	const uint32_t pos_idx = raw_idx & 0x7FFFFFFFu;
	const uint32_t next_idx = handle->index[frame + 1] & 0x7FFFFFFFu;

	if (next_idx < pos_idx)
		return false;

	const uint64_t read_pos = static_cast<uint64_t>(pos_idx) << handle->index_shift;
	const uint64_t next_pos = static_cast<uint64_t>(next_idx) << handle->index_shift;

	if (read_pos >= handle->file_size)
		return false;

	const bool is_uncompressed = (raw_idx & 0x80000000u) != 0;
	if (is_uncompressed)
	{
		if (!seek_file(handle->file, read_pos))
			return false;

		const size_t to_read = static_cast<size_t>(std::min<uint64_t>(handle->frame_size, handle->file_size - read_pos));
		const size_t got = fread(handle->frame_buf.data(), 1, to_read, handle->file);
		if (got == 0)
			return false;

		if (got < handle->frame_size)
			memset(handle->frame_buf.data() + got, 0, handle->frame_size - got);

		handle->cached_frame = frame;
		return true;
	}

	const uint64_t raw_span = next_pos - read_pos;
	const uint64_t avail = handle->file_size - read_pos;
	const uint64_t clamped = std::min(raw_span, avail);
	const uint64_t max_read = static_cast<uint64_t>(handle->frame_size) + (1ull << handle->index_shift) + 64u;
	if (clamped == 0 || clamped > max_read)
		return false;

	if (handle->read_buf.size() < clamped)
		handle->read_buf.resize(static_cast<size_t>(clamped));

	if (!seek_file(handle->file, read_pos))
		return false;

	const size_t got = fread(handle->read_buf.data(), 1, static_cast<size_t>(clamped), handle->file);
	if (got == 0)
		return false;

	/* CISO v1 uses raw Deflate (windowBits = -15, no zlib header) */
	const size_t out_len = tinfl_decompress_mem_to_mem(
		handle->frame_buf.data(),
		handle->frame_size,
		handle->read_buf.data(),
		got,
		0
	);
	if (out_len == TINFL_DECOMPRESS_MEM_TO_MEM_FAILED)
		return false;

	if (out_len < handle->frame_size)
		memset(handle->frame_buf.data() + out_len, 0, handle->frame_size - out_len);

	handle->cached_frame = frame;
	return true;
}

void* rc_hash_handle_cso_open_track(const char* path, uint32_t track, const rc_hash_iterator_t* iterator)
{
	/* PSP UMD images only have track 1 (or special track selectors) */
	if (track != 1 &&
	    track != RC_HASH_CDTRACK_FIRST_DATA &&
	    track != RC_HASH_CDTRACK_LAST &&
	    track != RC_HASH_CDTRACK_LARGEST)
	{
		return nullptr;
	}

	FILE* f = fopen(path, "rb");
	if (!f)
	{
		if (iterator)
			rc_hash_iterator_error_formatted(iterator, "Could not open CSO file: %s", path);
		return nullptr;
	}

	if (fseek(f, 0, SEEK_END) != 0)
	{
		fclose(f);
		return nullptr;
	}
	const int64_t fsize = tell_file(f);
	if (fsize < static_cast<int64_t>(CSO_HEADER_SIZE) || !seek_file(f, 0))
	{
		fclose(f);
		return nullptr;
	}

	uint8_t hdr[CSO_HEADER_SIZE];
	if (fread(hdr, 1, sizeof(hdr), f) != sizeof(hdr))
	{
		fclose(f);
		return nullptr;
	}

	if (memcmp(hdr, "ZISO", 4) == 0)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error(iterator, "ZSO (LZ4) images are not yet supported");
		return nullptr;
	}

	if (memcmp(hdr, "CISO", 4) != 0)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error(iterator, "Invalid CSO header magic");
		return nullptr;
	}

	const uint64_t total_bytes = read_le64(hdr + 8);
	const uint32_t block_size = read_le32(hdr + 16);
	const uint8_t version = hdr[20];
	const uint8_t align = hdr[21];

	if (version > 1)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error(iterator, "CSO v2 is not yet supported");
		return nullptr;
	}

	if (block_size < CSO_SECTOR_SIZE || block_size > CSO_MAX_FRAME_SIZE || (block_size & (block_size - 1)) != 0)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error_formatted(iterator, "Unsupported CSO block size: %u", block_size);
		return nullptr;
	}

	if (align > 20 || total_bytes == 0 || total_bytes > CSO_MAX_IMAGE_SIZE)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error(iterator, "Invalid CSO header parameters");
		return nullptr;
	}

	const uint64_t num_frames64 = (total_bytes + block_size - 1) / block_size;
	const uint64_t num_sectors64 = (total_bytes + CSO_SECTOR_SIZE - 1) / CSO_SECTOR_SIZE;
	if (num_frames64 == 0 || num_frames64 >= 0xFFFFFFFFull || num_sectors64 > 0xFFFFFFFFull)
	{
		fclose(f);
		return nullptr;
	}

	const uint64_t index_entries = num_frames64 + 1;
	const uint64_t index_bytes = index_entries * sizeof(uint32_t);
	if (index_bytes > static_cast<uint64_t>(fsize) - CSO_HEADER_SIZE)
	{
		fclose(f);
		if (iterator)
			rc_hash_iterator_error(iterator, "Truncated CSO index table");
		return nullptr;
	}

	auto* handle = new cso_track_handle_t();
	handle->file = f;
	handle->file_size = static_cast<uint64_t>(fsize);
	handle->total_bytes = total_bytes;
	handle->frame_size = block_size;
	handle->index_shift = align;
	handle->num_frames = static_cast<uint32_t>(num_frames64);
	handle->num_sectors = static_cast<uint32_t>(num_sectors64);
	handle->block_shift = 0;
	for (uint32_t s = block_size; s > CSO_SECTOR_SIZE; s >>= 1)
		++handle->block_shift;

	std::vector<uint8_t> raw_index(static_cast<size_t>(index_bytes));
	if (fread(raw_index.data(), 1, raw_index.size(), f) != raw_index.size())
	{
		fclose(f);
		delete handle;
		return nullptr;
	}

	handle->index.resize(static_cast<size_t>(index_entries));
	for (size_t i = 0; i < handle->index.size(); ++i)
		handle->index[i] = read_le32(raw_index.data() + i * 4);

	handle->frame_buf.resize(block_size);
	handle->read_buf.resize(static_cast<size_t>(block_size) + (1u << align));

	return handle;
}

size_t rc_hash_handle_cso_read_sector(void* track_handle, uint32_t sector, void* buffer, size_t requested_bytes)
{
	auto* handle = static_cast<cso_track_handle_t*>(track_handle);
	if (!handle || !buffer || requested_bytes == 0)
		return 0;

	uint8_t* out = static_cast<uint8_t*>(buffer);
	size_t bytes_read = 0;
	const uint32_t sector_mask = (1u << handle->block_shift) - 1u;

	while (requested_bytes > 0 && sector < handle->num_sectors)
	{
		const uint32_t frame = sector >> handle->block_shift;
		if (!load_cso_frame(handle, frame))
			break;

		const uint32_t sector_in_frame = sector & sector_mask;
		const size_t offset = static_cast<size_t>(sector_in_frame) * CSO_SECTOR_SIZE;
		const size_t chunk = std::min<size_t>(requested_bytes, CSO_SECTOR_SIZE);

		memcpy(out, handle->frame_buf.data() + offset, chunk);
		out += chunk;
		bytes_read += chunk;
		requested_bytes -= chunk;
		++sector;
	}

	return bytes_read;
}

uint32_t rc_hash_handle_cso_first_track_sector(void* /*track_handle*/)
{
	return 0;
}

void rc_hash_handle_cso_close_track(void* track_handle)
{
	auto* handle = static_cast<cso_track_handle_t*>(track_handle);
	if (handle)
	{
		if (handle->file)
			fclose(handle->file);
		delete handle;
	}
}
} // namespace

void rc_hash_get_cso_cdreader(struct rc_hash_cdreader* cdreader)
{
	memset(cdreader, 0, sizeof(*cdreader));
	cdreader->open_track_iterator = rc_hash_handle_cso_open_track;
	cdreader->read_sector = rc_hash_handle_cso_read_sector;
	cdreader->close_track = rc_hash_handle_cso_close_track;
	cdreader->first_track_sector = rc_hash_handle_cso_first_track_sector;
}

void rc_hash_init_cso_cdreader()
{
	struct rc_hash_cdreader cdreader;
	rc_hash_get_cso_cdreader(&cdreader);
	rc_hash_init_custom_cdreader(&cdreader);
}
