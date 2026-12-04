#ifndef HASHNOD_H
#define HASHNOD_H

#include <cstdint>
#include <string>

/* Opens a GameCube/Wii disc container (.rvz, .wia, .gcz, .wbfs, .ciso, .gcm, .tgc)
 * ONCE via nod, auto-detects GC vs Wii when console_id == 0, and returns the
 * lowercase 32-char RetroAchievements MD5 hash (or empty string on failure). */
std::string hash_nod_file(const char *path, uint32_t console_id);

#endif /* HASHNOD_H */
