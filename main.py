import asyncio
import hashlib
import json
import logging
import math
import os
import re
import shutil
import subprocess
import time
import urllib.request
import zipfile
from typing import Any, Dict, List, Optional
import decky_plugin

logger = getattr(decky_plugin, "logger", None)
if logger is None:
	logger = logging.getLogger("Emuchievements")
	log_file = getattr(decky_plugin, "DECKY_PLUGIN_LOG", None)
	if not log_file:
		log_dir = getattr(decky_plugin, "DECKY_PLUGIN_LOG_DIR", None)
		if log_dir:
			os.makedirs(log_dir, exist_ok=True)
			log_file = os.path.join(log_dir, "emuchievements.log")
	if log_file and not logger.handlers:
		handler = logging.FileHandler(log_file, encoding="utf-8")
		handler.setFormatter(logging.Formatter('[Emuchievements] %(asctime)s %(levelname)s %(message)s'))
		logger.addHandler(handler)
logger.setLevel(logging.DEBUG)

ARCHIVE_EXTENSIONS = {".zip", ".7z"}

# Known console/computer ROM folder names (never hashed as arcade even if zipped).
CONSOLE_FOLDERS = {
	# Nintendo
	"nes", "famicom", "fds", "snes", "sfc", "superfamicom", "snesna", "snesmsu1",
	"satellaview", "sufami", "gb", "gameboy", "gbc", "gbcolor", "gba", "sgb",
	"n64", "n64dd", "nds", "dsi", "3ds", "n3ds", "virtualboy", "vb",
	"pokemini", "pokemonmini", "gc", "gamecube", "wii", "wiiu", "switch",
	# Sega
	"mastersystem", "sms", "megadrive", "megadriv", "genesis", "megadrivejp",
	"gamegear", "gg", "sg1000", "sg-1000", "sega32x", "32x", "segacd", "megacd",
	"saturn", "dreamcast", "dc",
	# Sony
	"psx", "ps1", "playstation", "ps2", "playstation2", "ps3", "playstation3", "psp", "psvita", "vita",
	# NEC / Hudson
	"pcengine", "pce", "tg16", "turbografx16", "pcenginecd", "pcecd", "tg-cd",
	"supergrafx", "sgx", "pcfx",
	# Atari
	"atari2600", "a2600", "atari5200", "a5200", "atari7800", "a7800",
	"atarijaguar", "jaguar", "atarijaguarcd", "jaguarcd", "atarilynx", "lynx",
	"atarist", "atari800", "atarixe",
	# SNK (non-arcade; neogeo AES/MVS is arcade on RetroAchievements)
	"ngp", "ngpc", "neogeopocket", "neogeopocketcolor", "neogeocd", "neocd",
	# Bandai
	"wonderswan", "ws", "wonderswancolor", "wsc",
	# Other consoles & home computers
	"3do", "coleco", "colecovision", "intellivision", "intv", "vectrex",
	"odyssey2", "videopac", "channelf", "chf", "arcadia", "supervision",
	"megaduck", "arduboy", "wasm4", "tic80", "uzebox", "msx", "msx1", "msx2",
	"c64", "commodore64", "amiga", "amstradcpc", "cpc", "apple2", "appleii",
	"zxspectrum", "spectrum", "pc88", "pc8800", "pc98", "x1", "sharpx1",
	"x68000", "dos", "msdos", "dosbox", "scummvm", "oric", "thomson", "to8",
	"scv", "ti83", "cdi", "philipscdi", "amigacd32", "cd32",
}

# Unambiguous console ROM extensions for archive TOC verification.
# Intentionally excludes .bin and .rom since those can appear inside arcade ROMsets.
CONSOLE_ROM_EXTENSIONS = {
	# Nintendo
	".nes", ".fds", ".unif", ".unf", ".sfc", ".smc", ".swc", ".fig", ".bs",
	".gb", ".gbc", ".dmg", ".gba", ".n64", ".z64", ".v64", ".ndd", ".nds",
	".dsi", ".vb", ".min", ".3ds", ".3dsx", ".cia", ".cci", ".cxi",
	".gcm", ".gcz", ".rvz", ".wbfs", ".wia", ".wad",
	# Sega
	".md", ".gen", ".smd", ".sms", ".gg", ".sg", ".32x", ".gdi", ".cdi",
	# NEC / Hudson
	".pce", ".sgx",
	# Atari
	".a26", ".a52", ".a78", ".lnx", ".jag",
	# SNK handheld
	".ngp", ".ngc",
	# Bandai
	".ws", ".wsc",
	# Other consoles, discs & home computers
	".col", ".int", ".vec", ".sv", ".chf", ".pbp", ".cso", ".zso", ".ciso",
	".iso", ".cue", ".chd", ".m3u", ".d64", ".dsk", ".tap", ".tzx",
	".pzx", ".scl", ".trd", ".cas", ".mx1", ".mx2", ".woz", ".nib",
	".d88", ".arduboy", ".tic", ".wasm", ".uze", ".83p", ".83g", ".dosz", ".neo",
}

# Unambiguous RetroAchievements console IDs (matching rcheevos include/rc_consoles.h)
# used as fast-path hints for multi-console extensions (.chd, .iso, .cue, .bin, .m3u).
CONSOLE_CORE_HINTS = {
	"ppsspp": 41,               # RC_CONSOLE_PSP
	"pcsx2": 21,                # RC_CONSOLE_PLAYSTATION_2
	"lrps2": 21,                # RC_CONSOLE_PLAYSTATION_2
	"swanstation": 12,          # RC_CONSOLE_PLAYSTATION
	"beetle_psx": 12,           # RC_CONSOLE_PLAYSTATION
	"beetle_psx_hw": 12,        # RC_CONSOLE_PLAYSTATION
	"mednafen_psx": 12,         # RC_CONSOLE_PLAYSTATION
	"mednafen_psx_hw": 12,      # RC_CONSOLE_PLAYSTATION
	"pcsx_rearmed": 12,         # RC_CONSOLE_PLAYSTATION
	"flycast": 40,              # RC_CONSOLE_DREAMCAST
	"kronos": 39,               # RC_CONSOLE_SATURN
	"yabause": 39,              # RC_CONSOLE_SATURN
	"yabasanshiro": 39,         # RC_CONSOLE_SATURN
	"beetle_saturn": 39,        # RC_CONSOLE_SATURN
	"mednafen_saturn": 39,      # RC_CONSOLE_SATURN
	"beetle_pcfx": 49,          # RC_CONSOLE_PCFX
	"mednafen_pcfx": 49,        # RC_CONSOLE_PCFX
	"neocd": 56,                # RC_CONSOLE_NEO_GEO_CD
	"opera": 43,                # RC_CONSOLE_3DO
}

CONSOLE_FOLDER_HINTS = {
	"psp": 41,                  # RC_CONSOLE_PSP
	"ps2": 21,                  # RC_CONSOLE_PLAYSTATION_2
	"playstation2": 21,         # RC_CONSOLE_PLAYSTATION_2
	"psx": 12,                  # RC_CONSOLE_PLAYSTATION
	"ps1": 12,                  # RC_CONSOLE_PLAYSTATION
	"playstation": 12,          # RC_CONSOLE_PLAYSTATION
	"ps3": 82,                  # RC_CONSOLE_PLAYSTATION_3
	"playstation3": 82,         # RC_CONSOLE_PLAYSTATION_3
	"gc": 16,                   # RC_CONSOLE_GAMECUBE
	"gamecube": 16,             # RC_CONSOLE_GAMECUBE
	"wii": 19,                  # RC_CONSOLE_WII
	"dreamcast": 40,            # RC_CONSOLE_DREAMCAST
	"dc": 40,                   # RC_CONSOLE_DREAMCAST
	"saturn": 39,               # RC_CONSOLE_SATURN
	"segacd": 9,                # RC_CONSOLE_SEGA_CD
	"megacd": 9,                # RC_CONSOLE_SEGA_CD
	"pcenginecd": 76,           # RC_CONSOLE_PC_ENGINE_CD
	"pcecd": 76,                # RC_CONSOLE_PC_ENGINE_CD
	"tg-cd": 76,                # RC_CONSOLE_PC_ENGINE_CD
	"pcfx": 49,                 # RC_CONSOLE_PCFX
	"neogeocd": 56,             # RC_CONSOLE_NEO_GEO_CD
	"neocd": 56,                # RC_CONSOLE_NEO_GEO_CD
	"3do": 43,                  # RC_CONSOLE_3DO
	"atarijaguarcd": 77,        # RC_CONSOLE_ATARI_JAGUAR_CD
	"jaguarcd": 77,             # RC_CONSOLE_ATARI_JAGUAR_CD
}

LIBRETRO_CORE_RE = re.compile(r"([a-z0-9_-]+)_libretro", re.IGNORECASE)

# Only hint console IDs for genuinely multi-console formats.
# Single-console / container-dispatched formats (.cso, .rvz, .gcz, .wbfs, .wia,
# .ciso, .gcm, .pbp, carts) already dispatch directly without needing a hint.
MULTI_CONSOLE_EXTENSIONS = {".chd", ".iso", ".cue", ".bin", ".m3u"}
HASH_TIMEOUT_SECONDS = 45

DISC_DESCRIPTOR_EXTENSIONS = {".cue", ".gdi", ".m3u"}

ARCHIVE_SIDECAR_EXTENSIONS = {
	".txt", ".nfo", ".diz", ".url", ".pdf",
	".jpg", ".jpeg", ".png", ".bmp", ".gif",
	".srm", ".sav", ".ips", ".bps", ".ups",
}

CACHE_DIR_NAME = "achievements_cache"
GAMES_DIR_NAME = "games"
CACHE_INDEX_FILE = "index.json"
HASHLIBRARY_FILE = "hashlibrary.json"
HASHLIBRARY_TTL_SECONDS = 7 * 24 * 60 * 60
HASHLIBRARY_URL = "https://retroachievements.org/dorequest.php?r=hashlibrary"


def _get_cache_dir() -> str:
	base_dir = getattr(decky_plugin, "DECKY_PLUGIN_RUNTIME_DIR", None) or decky_plugin.DECKY_PLUGIN_SETTINGS_DIR
	cache_dir = os.path.join(base_dir, CACHE_DIR_NAME)
	os.makedirs(os.path.join(cache_dir, GAMES_DIR_NAME), exist_ok=True)
	return cache_dir


def _atomic_write_json(path: str, data: Any, indent: Optional[str] = None) -> None:
	parent = os.path.dirname(path)
	if parent:
		os.makedirs(parent, exist_ok=True)
	tmp_path = f"{path}.tmp.{os.getpid()}.{time.time_ns()}"
	try:
		with open(tmp_path, "w", encoding="utf-8") as f:
			if indent is not None:
				json.dump(data, f, indent=indent)
			else:
				json.dump(data, f, separators=(",", ":"))
		os.replace(tmp_path, path)
	except Exception:
		try:
			if os.path.exists(tmp_path):
				os.remove(tmp_path)
		except Exception:
			pass
		raise


def _parse_hashlibrary_payload(raw_text: str) -> Optional[Dict[str, int]]:
	parsed = json.loads(raw_text)
	if not isinstance(parsed, dict):
		return None
	md5list = None
	for key, value in parsed.items():
		if isinstance(key, str) and key.lower() == "md5list" and isinstance(value, dict):
			md5list = value
			break
	if md5list is None:
		return None
	normalized: Dict[str, int] = {}
	for md5, game_id in md5list.items():
		if not isinstance(md5, str) or game_id is None:
			continue
		try:
			normalized[md5.lower()] = int(game_id)
		except (TypeError, ValueError):
			continue
	return normalized


def _download_hashlibrary_sync(user_agent: str) -> Optional[Dict[str, int]]:
	ua = user_agent or "Emuchievements (+https://github.com/EmuDeck/Emuchievements)"
	try:
		req = urllib.request.Request(HASHLIBRARY_URL, headers={"User-Agent": ua})
		with urllib.request.urlopen(req, timeout=30) as resp:
			if getattr(resp, "status", 200) == 200:
				raw_text = resp.read().decode("utf-8", errors="replace")
				parsed = _parse_hashlibrary_payload(raw_text)
				if parsed:
					return parsed
	except Exception as e:
		logger.warning(f"urllib hashlibrary download failed, falling back to curl: {e}")

	try:
		clean_env = os.environ.copy()
		clean_env["LD_LIBRARY_PATH"] = ""
		result = subprocess.run(
			["curl", "-fsSL", "--max-time", "30", "-A", ua, HASHLIBRARY_URL],
			env=clean_env,
			capture_output=True,
			text=True,
			check=True,
		)
		parsed = _parse_hashlibrary_payload(result.stdout)
		if parsed:
			return parsed
	except Exception as e:
		logger.warning(f"curl hashlibrary download failed: {e}")

	return None


def _path_folder_candidates(path: str) -> List[str]:
	normalized = path.replace("\\", "/").rstrip("/")
	parts = [p for p in normalized.split("/") if p]
	if len(parts) < 2:
		return []

	candidates = [parts[-2].lower()]

	# Also check the system folder directly under a "roms" directory (e.g. roms/nes/USA/game.zip)
	parent_parts = [p.lower() for p in parts[:-1]]
	for idx in range(len(parent_parts) - 1, -1, -1):
		if parent_parts[idx] == "roms" and idx + 1 < len(parent_parts):
			folder = parent_parts[idx + 1]
			if folder not in candidates:
				candidates.append(folder)
			break

	return candidates


def _is_console_folder_path(path: str) -> bool:
	return any(folder in CONSOLE_FOLDERS for folder in _path_folder_candidates(path))


def _infer_console_id(path: str, launch_command: str = "") -> Optional[int]:
	ext = os.path.splitext(path)[1].lower()
	if ext not in MULTI_CONSOLE_EXTENSIONS:
		return None

	if launch_command:
		core_match = LIBRETRO_CORE_RE.search(launch_command)
		if core_match:
			core_id = CONSOLE_CORE_HINTS.get(core_match.group(1).lower())
			if core_id is not None:
				return core_id

	for folder in _path_folder_candidates(path):
		folder_id = CONSOLE_FOLDER_HINTS.get(folder)
		if folder_id is not None:
			return folder_id

	return None


async def _run_hash_binary_async(hash_bin: str, path: str, console_id: Optional[int] = None) -> List[str]:
	# Fix PyInstaller Library Issue as Per: https://github.com/xXJSONDeruloXx/Decky-Framegen/
	clean_env = os.environ.copy()
	clean_env["LD_LIBRARY_PATH"] = ""

	cmd = [hash_bin]
	if console_id is not None and console_id > 0:
		cmd.extend(["--console", str(console_id)])
	cmd.append(path)

	proc = await asyncio.create_subprocess_exec(
		*cmd,
		env=clean_env,
		stdout=asyncio.subprocess.PIPE,
		stderr=asyncio.subprocess.PIPE,
	)
	try:
		stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=HASH_TIMEOUT_SECONDS)
	except asyncio.TimeoutError:
		try:
			proc.kill()
		except ProcessLookupError:
			pass
		await proc.wait()
		raise subprocess.TimeoutExpired(cmd, HASH_TIMEOUT_SECONDS)

	stdout = stdout_bytes.decode("utf-8", errors="replace")
	stderr = stderr_bytes.decode("utf-8", errors="replace")
	if proc.returncode != 0:
		raise subprocess.CalledProcessError(proc.returncode or 1, cmd, output=stdout, stderr=stderr)

	hashes: List[str] = []
	for line in stdout.splitlines():
		h = line.strip().lower()
		if len(h) == 32 and h not in hashes:
			hashes.append(h)
	return hashes


def _get_supported_extensions_sync(hash_bin: str) -> List[str]:
	clean_env = os.environ.copy()
	clean_env["LD_LIBRARY_PATH"] = ""
	result = subprocess.run(
		[hash_bin, "--extensions"],
		env=clean_env,
		capture_output=True,
		text=True,
		check=True,
	)
	exts: List[str] = []
	for line in result.stdout.splitlines():
		ext = line.strip().lstrip(".").lower()
		if ext and ext not in exts:
			exts.append(ext)
	return exts


def _compute_arcade_hash(path: str) -> str:
	normalized = path.replace("\\", "/").rstrip("/")
	filename = normalized.rsplit("/", 1)[-1]
	stem, ext = os.path.splitext(filename)
	if ext.lower() not in ARCHIVE_EXTENSIONS or not stem:
		return ""
	if _is_console_folder_path(path):
		return ""
	return hashlib.md5(stem.encode("utf-8")).hexdigest()


def _entries_look_like_console_rom(entries: List[str]) -> bool:
	if not entries:
		return False

	exts = [os.path.splitext(e.replace("\\", "/").rsplit("/", 1)[-1])[1].lower() for e in entries]

	if any(ext in DISC_DESCRIPTOR_EXTENSIONS for ext in exts):
		return True

	non_sidecar_exts = [ext for ext in exts if ext not in ARCHIVE_SIDECAR_EXTENSIONS]
	relevant_exts = non_sidecar_exts if non_sidecar_exts else exts

	return len(relevant_exts) == 1 and relevant_exts[0] in CONSOLE_ROM_EXTENSIONS


def _list_archive_entries(path: str, hash_bin: str) -> Optional[List[str]]:
	ext = os.path.splitext(path)[1].lower()
	if ext == ".zip":
		try:
			with zipfile.ZipFile(path, "r") as zf:
				return [
					info.filename
					for info in zf.infolist()
					if not info.is_dir() and not info.filename.endswith(("/", "\\"))
				]
		except Exception as e:
			logger.warning(f"Could not inspect zip TOC for {path}: {e}")
			return None
	elif ext == ".7z":
		try:
			clean_env = os.environ.copy()
			clean_env["LD_LIBRARY_PATH"] = ""
			result = subprocess.run(
				[hash_bin, "--list", path],
				env=clean_env,
				capture_output=True,
				text=True,
				check=True
			)
			return [line for line in result.stdout.splitlines() if line]
		except Exception as e:
			logger.warning(f"Could not inspect 7z TOC for {path}: {e}")
			return None
	return None


def _backfill_console_metadata_sync(cache_dir: str, data: dict) -> int:
	apps = data.get("apps")
	if not isinstance(apps, dict):
		return 0

	games_dir = os.path.join(cache_dir, GAMES_DIR_NAME)
	meta_cache: Dict[int, tuple] = {}
	backfilled = 0

	for entry in apps.values():
		if not isinstance(entry, dict):
			continue
		if isinstance(entry.get("console_name"), str) and entry["console_name"]:
			continue
		try:
			gid = int(entry.get("game_id", 0))
		except (TypeError, ValueError):
			continue
		if gid <= 0:
			continue

		if gid not in meta_cache:
			console_id = 0
			console_name = ""
			game_path = os.path.join(games_dir, f"{gid}.json")
			if os.path.isfile(game_path):
				try:
					with open(game_path, "r", encoding="utf-8") as gf:
						cached_game = json.load(gf)
					game_obj = cached_game.get("game") if isinstance(cached_game, dict) else None
					if isinstance(game_obj, dict):
						raw_name = game_obj.get("consoleName") or game_obj.get("ConsoleName") or ""
						raw_cid = game_obj.get("consoleId") or game_obj.get("ConsoleID") or 0
						if isinstance(raw_name, str):
							console_name = raw_name
						try:
							console_id = int(raw_cid)
						except (TypeError, ValueError):
							console_id = 0
				except Exception as e:
					logger.warning(f"Failed reading console metadata from cached game {gid}: {e}")
			meta_cache[gid] = (console_id, console_name)

		console_id, console_name = meta_cache[gid]
		if console_name or console_id:
			entry["console_id"] = console_id
			entry["console_name"] = console_name
			backfilled += 1

	if backfilled > 0:
		try:
			_atomic_write_json(os.path.join(cache_dir, CACHE_INDEX_FILE), data)
			logger.info(f"Backfilled console metadata for {backfilled} cached apps in index.json")
		except Exception as e:
			logger.warning(f"Failed persisting backfilled console metadata: {e}")

	return backfilled


class Plugin:
	packet_size: int = 1000
	length: int = 0
	buffer: str = ""
	_hashlibrary: Optional[Dict[str, int]] = None
	_hashlibrary_fetched_at: float = 0.0
	_supported_extensions: Optional[List[str]] = None
	_hash_semaphore: Optional[asyncio.Semaphore] = None

	async def start_write_config(self, length, packet_size = 1000) -> None:
		Plugin.buffer = ""
		Plugin.length = length
		Plugin.packet_size = packet_size

	async def write_config(self, index, data) -> None:
		Plugin.buffer += data
		if index >= Plugin.length - 1:
			Plugin.length = 0
			config = json.loads(Plugin.buffer)
			Plugin.buffer = ""
			_atomic_write_json(
				os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"),
				config,
				indent="\t"
			)

	async def start_read_config(self, packet_size = 1000) -> int:
		Plugin.buffer = ""
		Plugin.length = 0
		Plugin.packet_size = packet_size
		with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "r") as f:
			config = json.load(f)
			Plugin.buffer = json.dumps(config, indent="\t")
			Plugin.length = math.ceil(len(Plugin.buffer) / float(Plugin.packet_size))
			return Plugin.length

	async def read_config(self, index) -> str:
		if index < Plugin.length - 1:
			return Plugin.buffer[index * Plugin.packet_size : (index + 1) * Plugin.packet_size]
		else:
			Plugin.length = 0
			config =  Plugin.buffer[index * Plugin.packet_size :]
			Plugin.buffer = ""
			return config

	async def get_supported_extensions(self) -> List[str]:
		if Plugin._supported_extensions is not None:
			return Plugin._supported_extensions
		try:
			hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
			loop = asyncio.get_running_loop()
			exts = await loop.run_in_executor(None, _get_supported_extensions_sync, hash_bin)
			if exts:
				Plugin._supported_extensions = exts
				logger.info(f"Loaded {len(exts)} supported extensions from backend hasher")
				return exts
		except Exception as e:
			logger.warning(f"Could not query supported extensions from backend hasher: {e}")
		return []

	async def hash(self, path: str) -> str:
		logger.debug(f"Hashing ROM: {path}")
		try:
			hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
			if Plugin._hash_semaphore is None:
				Plugin._hash_semaphore = asyncio.Semaphore(1)
			async with Plugin._hash_semaphore:
				hashes = await _run_hash_binary_async(hash_bin, path, None)
			hash_result = hashes[0] if hashes else ""
			logger.debug(f"Hash result for {path}: {hash_result}")
			return hash_result
		except subprocess.CalledProcessError as e:
			logger.error(f"Error hashing ROM {path}: exit {e.returncode}, stderr: {(e.stderr or '').strip()}")
			return ""
		except Exception as e:
			logger.error(f"Error hashing ROM {path}: {e}")
			raise

	async def hash_rom(self, path: str, launch_command: str = "", use_hint: bool = True) -> dict:
		if not os.path.isfile(path):
			logger.warning(f"ROM file not accessible (drive unmounted or moved?): {path}")
			return {"hashes": [], "hinted": False, "unavailable": True}

		console_id = _infer_console_id(path, launch_command) if use_hint else None
		try:
			hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
			if Plugin._hash_semaphore is None:
				Plugin._hash_semaphore = asyncio.Semaphore(1)
			# Serialize local ROM hashing so microSD/handheld storage doesn't thrash on parallel random seeks
			async with Plugin._hash_semaphore:
				logger.debug(f"Hashing ROM: {path} (console_hint={console_id})")
				hashes = await _run_hash_binary_async(hash_bin, path, console_id)
			logger.debug(f"Hash candidates for {path} (hint={console_id}): {hashes}")
			return {"hashes": hashes, "hinted": console_id is not None, "unavailable": False}
		except subprocess.TimeoutExpired:
			logger.warning(f"Timed out hashing ROM after {HASH_TIMEOUT_SECONDS}s: {path}")
			return {"hashes": [], "hinted": False, "unavailable": False, "timed_out": True}
		except subprocess.CalledProcessError as e:
			logger.error(f"Error hashing ROM {path}: exit {e.returncode}, stderr: {(e.stderr or '').strip()}")
			return {"hashes": [], "hinted": console_id is not None, "unavailable": False}
		except Exception as e:
			logger.error(f"Error hashing ROM {path}: {e}")
			return {"hashes": [], "hinted": console_id is not None, "unavailable": False}

	async def hash_arcade(self, path: str) -> str:
		arcade_hash = _compute_arcade_hash(path)
		logger.debug(f"Arcade filename hash for {path}: {arcade_hash}")
		return arcade_hash

	async def is_console_archive(self, path: str) -> bool:
		hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
		entries = _list_archive_entries(path, hash_bin)
		if entries is None:
			return False
		is_console = _entries_look_like_console_rom(entries)
		logger.debug(f"Archive TOC check for {path}: {len(entries)} entries, is_console={is_console}")
		return is_console

	
	async def get_cache_index(self) -> Optional[dict]:
		try:
			cache_dir = _get_cache_dir()
			index_path = os.path.join(cache_dir, CACHE_INDEX_FILE)
			if not os.path.isfile(index_path):
				logger.info(f"Achievement cache index not found at {index_path}")
				return None
			with open(index_path, "r", encoding="utf-8") as f:
				data = json.load(f)
			if not isinstance(data, dict):
				return None
			loop = asyncio.get_running_loop()
			await loop.run_in_executor(None, _backfill_console_metadata_sync, cache_dir, data)
			apps_count = len(data.get("apps", {})) if isinstance(data.get("apps"), dict) else 0
			logger.info(f"Loaded achievement cache index ({apps_count} apps) from {index_path}")
			return data
		except Exception as e:
			logger.error(f"Error reading achievement cache index: {e}")
			return None

	async def save_cache_index(self, index_data: dict) -> bool:
		try:
			index_path = os.path.join(_get_cache_dir(), CACHE_INDEX_FILE)
			_atomic_write_json(index_path, index_data)
			apps_count = len(index_data.get("apps", {})) if isinstance(index_data.get("apps"), dict) else 0
			logger.info(f"Saved achievement cache index ({apps_count} apps) to {index_path}")
			return True
		except Exception as e:
			logger.error(f"Error saving achievement cache index: {e}")
			return False

	async def get_cached_game(self, game_id: int) -> Optional[dict]:
		try:
			gid = int(game_id)
			if gid <= 0:
				return None
			game_path = os.path.join(_get_cache_dir(), GAMES_DIR_NAME, f"{gid}.json")
			if not os.path.isfile(game_path):
				return None
			with open(game_path, "r", encoding="utf-8") as f:
				data = json.load(f)
			return data if isinstance(data, dict) else None
		except Exception as e:
			logger.error(f"Error reading cached game {game_id}: {e}")
			return None

	async def save_cached_game(self, game_id: int, game_data: dict) -> bool:
		try:
			gid = int(game_id)
			if gid <= 0:
				return False
			game_path = os.path.join(_get_cache_dir(), GAMES_DIR_NAME, f"{gid}.json")
			_atomic_write_json(game_path, game_data)
			logger.debug(f"Saved cached game {gid} to {game_path}")
			return True
		except Exception as e:
			logger.error(f"Error saving cached game {game_id}: {e}")
			return False

	async def delete_cached_game(self, game_id: int) -> bool:
		try:
			gid = int(game_id)
			if gid <= 0:
				return False
			game_path = os.path.join(_get_cache_dir(), GAMES_DIR_NAME, f"{gid}.json")
			if os.path.isfile(game_path):
				os.remove(game_path)
				logger.debug(f"Deleted cached game {gid}")
			return True
		except Exception as e:
			logger.error(f"Error deleting cached game {game_id}: {e}")
			return False

	async def clear_achievement_cache(self, keep_hashlibrary: bool = False) -> bool:
		try:
			cache_dir = _get_cache_dir()
			index_path = os.path.join(cache_dir, CACHE_INDEX_FILE)
			if os.path.isfile(index_path):
				os.remove(index_path)

			games_dir = os.path.join(cache_dir, GAMES_DIR_NAME)
			if os.path.isdir(games_dir):
				shutil.rmtree(games_dir, ignore_errors=True)
				os.makedirs(games_dir, exist_ok=True)

			if not keep_hashlibrary:
				hashlib_path = os.path.join(cache_dir, HASHLIBRARY_FILE)
				if os.path.isfile(hashlib_path):
					os.remove(hashlib_path)
				Plugin._hashlibrary = None
				Plugin._hashlibrary_fetched_at = 0.0

			logger.info(f"Cleared achievement cache (keep_hashlibrary={keep_hashlibrary})")
			return True
		except Exception as e:
			logger.error(f"Error clearing achievement cache: {e}")
			return False

	async def ensure_hashlibrary(self, force: bool = False, user_agent: str = "") -> dict:
		now = time.time()
		if not force and Plugin._hashlibrary is not None and (now - Plugin._hashlibrary_fetched_at) < HASHLIBRARY_TTL_SECONDS:
			logger.info(f"Using in-memory hashlibrary ({len(Plugin._hashlibrary)} hashes)")
			return {"ok": True, "source": "memory", "count": len(Plugin._hashlibrary)}

		hashlib_path = os.path.join(_get_cache_dir(), HASHLIBRARY_FILE)
		if not force and os.path.isfile(hashlib_path):
			try:
				with open(hashlib_path, "r", encoding="utf-8") as f:
					cached = json.load(f)
				fetched_at = float(cached.get("fetched_at", 0)) if isinstance(cached, dict) else 0.0
				md5list = cached.get("md5list") if isinstance(cached, dict) else None
				if isinstance(md5list, dict) and len(md5list) > 0 and (now - fetched_at) < HASHLIBRARY_TTL_SECONDS:
					Plugin._hashlibrary = md5list
					Plugin._hashlibrary_fetched_at = fetched_at
					logger.info(f"Loaded hashlibrary from disk cache ({len(md5list)} hashes, age={int(now - fetched_at)}s)")
					return {"ok": True, "source": "disk", "count": len(md5list)}
			except Exception as e:
				logger.warning(f"Failed loading cached hashlibrary from disk: {e}")

		logger.info(f"Downloading hashlibrary from RetroAchievements (force={force})")
		loop = asyncio.get_running_loop()
		downloaded = await loop.run_in_executor(None, _download_hashlibrary_sync, user_agent)
		if downloaded:
			Plugin._hashlibrary = downloaded
			Plugin._hashlibrary_fetched_at = now
			try:
				_atomic_write_json(hashlib_path, {"fetched_at": now, "md5list": downloaded})
			except Exception as e:
				logger.warning(f"Failed writing hashlibrary cache to disk: {e}")
			logger.info(f"Downloaded and cached hashlibrary ({len(downloaded)} hashes)")
			return {"ok": True, "source": "network", "count": len(downloaded)}

		# Fallback to stale disk cache if download failed
		if os.path.isfile(hashlib_path):
			try:
				with open(hashlib_path, "r", encoding="utf-8") as f:
					cached = json.load(f)
				md5list = cached.get("md5list") if isinstance(cached, dict) else None
				if isinstance(md5list, dict) and len(md5list) > 0:
					Plugin._hashlibrary = md5list
					Plugin._hashlibrary_fetched_at = float(cached.get("fetched_at", 0))
					logger.warning(f"Using stale disk hashlibrary ({len(md5list)} hashes) after download failure")
					return {"ok": True, "source": "stale_disk", "count": len(md5list)}
			except Exception as e:
				logger.warning(f"Failed loading stale disk hashlibrary: {e}")

		return {"ok": False, "source": "none", "count": 0, "error": "Failed to load hashlibrary"}

	async def lookup_hash(self, md5: str) -> Optional[int]:
		if not md5:
			return None
		if Plugin._hashlibrary is None:
			hashlib_path = os.path.join(_get_cache_dir(), HASHLIBRARY_FILE)
			if os.path.isfile(hashlib_path):
				try:
					with open(hashlib_path, "r", encoding="utf-8") as f:
						cached = json.load(f)
					md5list = cached.get("md5list") if isinstance(cached, dict) else None
					if isinstance(md5list, dict):
						Plugin._hashlibrary = md5list
						Plugin._hashlibrary_fetched_at = float(cached.get("fetched_at", 0))
				except Exception as e:
					logger.warning(f"Error loading hashlibrary in lookup_hash: {e}")
		if Plugin._hashlibrary is None:
			return None
		return Plugin._hashlibrary.get(md5.lower())

	async def lookup_game_id_hash(self, game_id: int) -> Optional[str]:
		try:
			gid = int(game_id)
		except (TypeError, ValueError):
			return None
		if Plugin._hashlibrary is None:
			return None
		for md5, mapped_id in Plugin._hashlibrary.items():
			if mapped_id == gid:
				return md5
		return None

	async def log_frontend(self, level: str, message: str) -> None:
		if level == "error":
			logger.error(f"[frontend] {message}")
		elif level == "warn":
			logger.warning(f"[frontend] {message}")
		else:
			logger.info(f"[frontend] {message}")

	async def reset(self) -> None:
		Plugin.length = 0
		Plugin.buffer = ""
		Plugin.packet_size = 1000

	async def _log_tool_versions(self):
		hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
		logger.info(f"Hash binary: {hash_bin} (exists: {os.path.exists(hash_bin)})")
		if os.path.exists(hash_bin):
			exts = await Plugin.get_supported_extensions(self)
			logger.info(f"Backend hasher supported extensions: {len(exts)}")

	# Asyncio-compatible long-running code, executed in a task when the plugin is loaded
	async def _main(self):
		await Plugin._log_tool_versions(self)
		try:
			logger.info(f"Achievement cache dir: {_get_cache_dir()}")
		except Exception as e:
			logger.error(f"Could not initialize achievement cache dir: {e}")
		if not os.path.exists(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json")):
			with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "w") as f:
				json.dump({
					"username": "",
					"api_key": "",
					"cache": {
						"ids": {}
					},
					"hidden": False
				}, f, indent="\t")


	async def _unload(self):
		pass

	async def _migration(self):
		decky_plugin.migrate_settings(
			os.path.join(decky_plugin.DECKY_HOME, "settings", "emuchievements.json"))
		if os.path.exists(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json")):
			os.rename(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "emuchievements.json"),
					os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"))
