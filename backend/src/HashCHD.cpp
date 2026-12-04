/*
 * Adapted from upstream RetroAchievements/RALibretro src/HashCHD.cpp
 * Supports CD-ROM, GD-ROM, DVD-ROM (chdman createdvd), and parent/child delta CHDs.
 */

#include "HashCHD.h"

#include <rc_hash.h>
#include <rc_hash_internal.h>
#include <libchdr/chd.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <string>
#include <vector>

#ifdef _WIN32
  #define strcasecmp _stricmp
  #define strncasecmp _strnicmp
#else
  #include <strings.h>
#endif

typedef struct chd_track_handle_t
{
	chd_file* file;              /* CHD file handle */
	chd_file* parent;            /* Optional parent CHD handle (for delta CHDs) */
	uint8_t* hunkmem;            /* Loaded hunk data */
	uint32_t hunknum;            /* Loaded hunk number */
	uint32_t frames_per_hunk;    /* Number of frames per hunk */
	uint32_t first_sector;       /* First sector associated to the track */
	uint32_t first_frame;        /* First CHD frame associated to the track */
	uint32_t frames_in_track;    /* Number of frames in the track */
	uint32_t sector_data_size;   /* Number of data bytes in each sector */
	uint32_t sector_header_size; /* Size of header data for each sector */
} chd_track_handle_t;

typedef struct metadata
{
	uint32_t frames;
	uint32_t pad;
	uint32_t pregap;
	uint32_t postgap;
	uint32_t track;
	uint32_t sector_offset;
	uint32_t frame_offset;
	char type[64];
	char subtype[32];
	char pgtype[32];
	char pgsub[32];
} metadata_t;

#ifdef _MSC_VER
  #pragma warning(push)
  #pragma warning(disable : 4996)
#endif

static bool rc_hash_get_chd_metadata(chd_file* file, uint32_t idx, metadata_t* metadata)
{
	char meta[256];
	uint32_t meta_size;
	chd_error err;

	err = chd_get_metadata(file, CDROM_TRACK_METADATA2_TAG, idx, meta, sizeof(meta), &meta_size, NULL, NULL);
	if (err == CHDERR_NONE)
	{
		sscanf(meta, CDROM_TRACK_METADATA2_FORMAT, &metadata->track, metadata->type,
		       metadata->subtype, &metadata->frames, &metadata->pregap, metadata->pgtype, metadata->pgsub,
		       &metadata->postgap);
		return true;
	}

	err = chd_get_metadata(file, CDROM_TRACK_METADATA_TAG, idx, meta, sizeof(meta), &meta_size, NULL, NULL);
	if (err == CHDERR_NONE)
	{
		sscanf(meta, CDROM_TRACK_METADATA_FORMAT, &metadata->track, metadata->type,
		       metadata->subtype, &metadata->frames);
		return true;
	}

	err = chd_get_metadata(file, GDROM_TRACK_METADATA_TAG, idx, meta, sizeof(meta), &meta_size, NULL, NULL);
	if (err == CHDERR_NONE)
	{
		sscanf(meta, GDROM_TRACK_METADATA_FORMAT, &metadata->track, metadata->type,
		       metadata->subtype, &metadata->frames, &metadata->pad, &metadata->pregap, metadata->pgtype,
		       metadata->pgsub, &metadata->postgap);
		return true;
	}

	/* A DVD only has one track, so if we're looking for the first metadata, and haven't found it yet,
	 * look for the DVD tag and go with it. */
	if (idx == 0)
	{
		err = chd_get_metadata(file, DVD_METADATA_TAG, idx, meta, sizeof(meta), &meta_size, NULL, NULL);
		if (err == CHDERR_NONE)
		{
			const chd_header* header = chd_get_header(file);
			/* DVD-ROM track doesn't have metadata. It's just raw 2048 byte sectors with no header/footer (MODE1) */
			memset(metadata, 0, sizeof(*metadata));
			metadata->track = 1;
			metadata->frames = (uint32_t)header->unitcount;
			memcpy(metadata->type, "MODE1", strlen("MODE1") + 1);
			return true;
		}
	}

	return false;
}

#ifdef _MSC_VER
  #pragma warning(pop)
#endif

static bool rc_hash_find_chd_track(chd_file* file, uint32_t track, metadata_t* metadata)
{
	uint32_t largest_size = 0;
	uint32_t largest_idx = 0;
	uint32_t sector_offset = 0;
	uint32_t frame_offset = 0;
	uint32_t padding_frames = 0;
	uint32_t idx;

	/* CHD doesn't keep track of sessions. Assume the first session is a single track and hope for the best */
	if (track == RC_HASH_CDTRACK_FIRST_OF_SECOND_SESSION)
		track = 2;

	for (idx = 0; true; idx++)
	{
		if (!rc_hash_get_chd_metadata(file, idx, metadata))
			break;

		/* calculate the actual sector offset of the track */
		metadata->sector_offset = sector_offset;
		sector_offset += metadata->frames;

		/* calculate the frame offset within the CHD. Apparently each track is padded to a
		 * multiple of 4 frames, regardless of the number of frames in a hunk. */
		frame_offset += metadata->pregap;
		metadata->frame_offset = frame_offset;
		padding_frames = ((metadata->frames + 3) & ~3) - metadata->frames;
		frame_offset += metadata->frames + padding_frames;

		if (metadata->track == track)
			return true;

		if (strcmp(metadata->type, "AUDIO") == 0)
			continue;

		if (track == RC_HASH_CDTRACK_FIRST_DATA)
			return true;

		if (metadata->frames > largest_size)
		{
			largest_size = metadata->frames;
			largest_idx = idx;
		}
	}

	if (idx == 0)
		return false;

	switch (track)
	{
		case RC_HASH_CDTRACK_LAST:
			return true;

		case RC_HASH_CDTRACK_LARGEST:
			if (idx - 1 == largest_idx)
				return true;

			/* Re-walk to largest_idx so sector_offset and frame_offset are accurate */
			sector_offset = 0;
			frame_offset = 0;
			for (uint32_t i = 0; i <= largest_idx; ++i)
			{
				if (!rc_hash_get_chd_metadata(file, i, metadata))
					return false;
				metadata->sector_offset = sector_offset;
				sector_offset += metadata->frames;
				frame_offset += metadata->pregap;
				metadata->frame_offset = frame_offset;
				padding_frames = ((metadata->frames + 3) & ~3) - metadata->frames;
				frame_offset += metadata->frames + padding_frames;
			}
			return true;

		default:
			return false;
	}
}

static size_t rc_hash_handle_chd_read_sector(void* track_handle, uint32_t sector,
                                             void* buffer, size_t requested_bytes)
{
	chd_track_handle_t* chd_track = (chd_track_handle_t*)track_handle;
	const chd_header* header = chd_get_header(chd_track->file);
	uint32_t hunk, offset, chd_frame;
	size_t bytes_read = 0;

	if (sector < chd_track->first_sector || chd_track->frames_per_hunk == 0 || chd_track->sector_data_size == 0)
		return 0;

	/* convert the real sector to the chd frame and then use that to find the hunk that contains it */
	chd_frame = sector - chd_track->first_sector;
	if (chd_frame >= chd_track->frames_in_track)
		return 0;
	chd_frame += chd_track->first_frame;

	hunk = chd_frame / chd_track->frames_per_hunk;
	offset = (chd_frame % chd_track->frames_per_hunk) * header->unitbytes + chd_track->sector_header_size;

	do {
		if (hunk != chd_track->hunknum)
		{
			if (chd_read(chd_track->file, hunk, chd_track->hunkmem) != CHDERR_NONE)
				return bytes_read;

			chd_track->hunknum = hunk;
		}

		if (requested_bytes <= chd_track->sector_data_size)
		{
			memcpy(buffer, &chd_track->hunkmem[offset], requested_bytes);
			bytes_read += requested_bytes;
			break;
		}

		memcpy(buffer, &chd_track->hunkmem[offset], chd_track->sector_data_size);
		bytes_read += chd_track->sector_data_size;
		buffer = ((uint8_t*)buffer) + chd_track->sector_data_size;
		requested_bytes -= chd_track->sector_data_size;

		offset += header->unitbytes;
		if (offset >= header->hunkbytes)
		{
			offset = chd_track->sector_header_size;
			hunk++;
		}
	} while (true);

	return bytes_read;
}

static uint32_t rc_hash_handle_chd_first_track_sector(void* track_handle)
{
	chd_track_handle_t* chd_track = (chd_track_handle_t*)track_handle;
	return chd_track->first_sector;
}

static void rc_hash_handle_chd_close_track(void* track_handle)
{
	chd_track_handle_t* chd_track = (chd_track_handle_t*)track_handle;
	if (chd_track)
	{
		if (chd_track->hunkmem)
			free(chd_track->hunkmem);

		if (chd_track->file)
			chd_close(chd_track->file);

		if (chd_track->parent)
			chd_close(chd_track->parent);

		free(chd_track);
	}
}

static void* rc_hash_handle_chd_open_track(const char* path, uint32_t track, const rc_hash_iterator_t* iterator)
{
	chd_track_handle_t* chd_track;
	chd_file* file = NULL;
	chd_file* parent = NULL;
	const chd_header* header;
	metadata_t metadata;
	uint8_t buffer[32];

	chd_error err = chd_open(path, CHD_OPEN_READ, NULL, &file);
	if (err != CHDERR_NONE)
	{
		if (err != CHDERR_REQUIRES_PARENT)
		{
			if (iterator)
				rc_hash_iterator_error_formatted(iterator, "chd_open failed: %s", chd_error_string(err));
			return NULL;
		}

		if (iterator)
			rc_hash_iterator_verbose(iterator, "Parent CHD required");

		chd_header child_header;
		err = chd_read_header(path, &child_header);
		if (err != CHDERR_NONE)
		{
			if (iterator)
				rc_hash_iterator_error_formatted(iterator, "chd_read_header failed: %s", chd_error_string(err));
			return NULL;
		}

		std::filesystem::path child_path(path);
		std::string filename = child_path.filename().string();
		std::filesystem::path directory = child_path.parent_path();
		if (directory.empty())
			directory = ".";

		std::vector<std::filesystem::path> matchingFiles;
		std::error_code ec;
		for (const auto& entry : std::filesystem::directory_iterator(directory, ec))
		{
			if (ec)
				break;
			if (!entry.is_regular_file(ec))
				continue;
			std::string ext = entry.path().extension().string();
			if (strcasecmp(ext.c_str(), ".chd") == 0)
				matchingFiles.push_back(entry.path());
		}

		if (ec)
		{
			if (iterator)
				rc_hash_iterator_error_formatted(iterator, "Failed to locate parent chd: iterate directory failed");
			return NULL;
		}

		/* prioritize files sharing the first four characters with the child CHD */
		for (size_t i = 1; i < matchingFiles.size(); ++i)
		{
			std::string candidate_name = matchingFiles[i].filename().string();
			if (candidate_name.length() > 4 && strncasecmp(candidate_name.c_str(), filename.c_str(), 4) == 0)
			{
				std::rotate(matchingFiles.begin(), matchingFiles.begin() + i, matchingFiles.begin() + i + 1);
			}
		}

		uint8_t zeroes[32];
		memset(zeroes, 0, sizeof(zeroes));
		const bool hasParentMD5 = memcmp(zeroes, child_header.parentmd5, sizeof(child_header.parentmd5)) != 0;
		const bool hasParentSHA1 = memcmp(zeroes, child_header.parentsha1, sizeof(child_header.parentsha1)) != 0;

		for (const auto& candidate : matchingFiles)
		{
			std::string candidate_name = candidate.filename().string();
			if (candidate_name.length() == filename.length() && strcasecmp(candidate_name.c_str(), filename.c_str()) == 0)
				continue;

			chd_header parent_header;
			err = chd_read_header(candidate.c_str(), &parent_header);
			if (err != CHDERR_NONE)
				continue;

			if (hasParentMD5 && memcmp(parent_header.md5, child_header.parentmd5, sizeof(parent_header.md5)) != 0)
				continue;
			if (hasParentSHA1 && memcmp(parent_header.sha1, child_header.parentsha1, sizeof(parent_header.sha1)) != 0)
				continue;

			err = chd_open(candidate.c_str(), CHD_OPEN_READ, NULL, &parent);
			if (err != CHDERR_NONE)
			{
				if (iterator)
					rc_hash_iterator_error_formatted(iterator, "chd_open for parent failed: %s", chd_error_string(err));
				return NULL;
			}
			break;
		}

		if (parent == NULL)
		{
			if (iterator)
				rc_hash_iterator_error_formatted(iterator, "Could not find parent chd");
			return NULL;
		}

		err = chd_open(path, CHD_OPEN_READ, parent, &file);
		if (err != CHDERR_NONE)
		{
			chd_close(parent);
			if (iterator)
				rc_hash_iterator_error_formatted(iterator, "chd_open for child failed: %s", chd_error_string(err));
			return NULL;
		}
	}

	memset(&metadata, 0, sizeof(metadata));
	if (!rc_hash_find_chd_track(file, track, &metadata))
	{
		chd_close(file);
		if (parent)
			chd_close(parent);
		return NULL;
	}

	header = chd_get_header(file);
	if (!header || header->unitbytes == 0 || header->hunkbytes == 0)
	{
		chd_close(file);
		if (parent)
			chd_close(parent);
		return NULL;
	}

	chd_track = (chd_track_handle_t*)calloc(1, sizeof(chd_track_handle_t));
	chd_track->file = file;
	chd_track->parent = parent;
	chd_track->hunknum = (uint32_t)-1;
	chd_track->hunkmem = (uint8_t*)malloc(header->hunkbytes);
	chd_track->frames_per_hunk = header->hunkbytes / header->unitbytes;
	chd_track->first_sector = metadata.sector_offset;
	chd_track->first_frame = metadata.frame_offset;
	chd_track->frames_in_track = metadata.frames;

	if (strcmp(metadata.type, "MODE1_RAW") == 0)
	{
		/* 16-byte header, 2048 bytes data, 288 byte footer */
		chd_track->sector_data_size = 2048;
		chd_track->sector_header_size = 16;
		return chd_track;
	}
	else if (strcmp(metadata.type, "MODE2_RAW") == 0)
	{
		/* assume MODE2 until we inspect sector 16 */
		chd_track->sector_data_size = 2336;
	}
	else if (strcmp(metadata.type, "MODE1") == 0)
	{
		/* 2048 bytes of data from MODE1_RAW without header/footer (includes DVD-ROM) */
		chd_track->sector_data_size = 2048;
		chd_track->sector_header_size = 0;
		return chd_track;
	}
	else if (strcmp(metadata.type, "AUDIO") == 0)
	{
		/* 2352 bytes of raw data */
		chd_track->sector_data_size = 2352;
		chd_track->sector_header_size = 0;
		return chd_track;
	}
	else
	{
		/* libchdr claims all sectors are 2448 bytes (header->unitbytes); inspect sector 16 */
		chd_track->sector_data_size = 2352;
		chd_track->sector_header_size = 0;
	}

	/* read the first 32 bytes of sector 16 (TOC) so we can attempt to identify the disc format */
	if (rc_hash_handle_chd_read_sector(chd_track, chd_track->first_sector + 16, buffer, sizeof(buffer)) != sizeof(buffer))
	{
		rc_hash_handle_chd_close_track(chd_track);
		return NULL;
	}

	/* if this is a CDROM-XA data source, the "CD001" tag will be 25 bytes into the sector */
	if (memcmp(&buffer[25], "CD001", 5) == 0)
	{
		/* MODE2 XA1: 16-byte header, 8 byte subheader, 2048 bytes data
		 * MODE2 XA2: 16-byte header, 8 byte subheader, 2324 bytes data */
		chd_track->sector_data_size = (buffer[16 + 2] & 0x20) ? 2324 : 2048;
		chd_track->sector_header_size = 24;
	}
	/* otherwise it should be 17 bytes into the sector */
	else if (memcmp(&buffer[17], "CD001", 5) == 0)
	{
		chd_track->sector_data_size = ((buffer[15] & 3) == 1) ? 2048 : 2336;
		chd_track->sector_header_size = 16;
	}
	/* also check for data not containing header/footer */
	else if (memcmp(&buffer[1], "CD001", 5) == 0)
	{
		chd_track->sector_data_size = 2048;
		chd_track->sector_header_size = 0;
	}
	/* if we didn't find a CD001 tag, this format may predate ISO-9660 */
	else if (memcmp(&buffer[0], "\x00\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF\x00", 12) == 0)
	{
		chd_track->sector_data_size = ((buffer[15] & 3) == 1) ? 2048 : 2336;
		chd_track->sector_header_size = 16;
	}
	else
	{
		chd_track->sector_data_size = 2048;
		chd_track->sector_header_size = 0;
	}

	return chd_track;
}

void rc_hash_get_chd_cdreader(struct rc_hash_cdreader* cdreader)
{
	memset(cdreader, 0, sizeof(*cdreader));
	cdreader->open_track_iterator = rc_hash_handle_chd_open_track;
	cdreader->read_sector = rc_hash_handle_chd_read_sector;
	cdreader->close_track = rc_hash_handle_chd_close_track;
	cdreader->first_track_sector = rc_hash_handle_chd_first_track_sector;
}

void rc_hash_init_chd_cdreader()
{
	struct rc_hash_cdreader cdreader;
	rc_hash_get_chd_cdreader(&cdreader);
	rc_hash_init_custom_cdreader(&cdreader);
}
