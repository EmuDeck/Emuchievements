import asyncio
import hashlib
import json
import logging
import math
import os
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
	"psx", "ps1", "playstation", "ps2", "playstation2", "psp", "psvita", "vita",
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
	".col", ".int", ".vec", ".sv", ".chf", ".pbp", ".cso", ".ciso",
	".iso", ".cue", ".chd", ".m3u", ".d64", ".dsk", ".tap", ".tzx",
	".pzx", ".scl", ".trd", ".cas", ".mx1", ".mx2", ".woz", ".nib",
	".d88", ".arduboy", ".tic", ".wasm", ".uze", ".83p", ".83g", ".dosz",
}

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


def _is_console_folder_path(path: str) -> bool:
	normalized = path.replace("\\", "/").rstrip("/")
	parts = [p for p in normalized.split("/") if p]
	if len(parts) < 2:
		return False

	candidates = [parts[-2].lower()]

	# Also check the system folder directly under a "roms" directory (e.g. roms/nes/USA/game.zip)
	parent_parts = [p.lower() for p in parts[:-1]]
	for idx in range(len(parent_parts) - 1, -1, -1):
		if parent_parts[idx] == "roms" and idx + 1 < len(parent_parts):
			candidates.append(parent_parts[idx + 1])
			break

	return any(folder in CONSOLE_FOLDERS for folder in candidates)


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


class Plugin:
	packet_size: int = 1000
	length: int = 0
	buffer: str = ""
	_hashlibrary: Optional[Dict[str, int]] = None
	_hashlibrary_fetched_at: float = 0.0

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

	async def hash(self, path: str) -> str:
		# lib = ctypes.CDLL(f"{helpers.get_homebrew_path(helpers.get_home_path(helpers.get_user()))}/plugins/{plugin}/bin/Emuchievements.so")
		# hash = lib.hash
		# hash.argtypes = [ctypes.c_char_p]
		# hash.restype = ctypes.c_char_p
		# return hash(path.encode('utf-8'))

		# return os.popen(
		# 	f"'{os.path.join(decky_plugin.DECKY_PLUGIN_DIR, 'bin', 'hash')}' \"{path}\"").read().strip()

		logger.debug(f"Hashing ROM: {path}")
		try:
			# Fix PyInstaller Library Issue as Per: https://github.com/xXJSONDeruloXx/Decky-Framegen/
			clean_env = os.environ.copy()
			clean_env["LD_LIBRARY_PATH"] = ""

			hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")

			cmd = [hash_bin, path]

			result = subprocess.run(
				cmd,
				env=clean_env,
				capture_output=True,
				text=True,
				check=True
			)
			hash_result = result.stdout.strip()
			logger.debug(f"Hash result for {path}: {hash_result}")
			return hash_result
		except subprocess.CalledProcessError as e:
			logger.error(f"Error hashing ROM {path}: exit {e.returncode}, stderr: {e.stderr.strip()}")
		except Exception as e:
			logger.error(f"Error hashing ROM {path}: {e}")
			raise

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
			index_path = os.path.join(_get_cache_dir(), CACHE_INDEX_FILE)
			if not os.path.isfile(index_path):
				logger.info(f"Achievement cache index not found at {index_path}")
				return None
			with open(index_path, "r", encoding="utf-8") as f:
				data = json.load(f)
			if not isinstance(data, dict):
				return None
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

	def _find_flatpak(self) -> str:
		for candidate in ["/usr/bin/flatpak", "/usr/local/bin/flatpak", "/run/host/usr/bin/flatpak"]:
			if os.path.isfile(candidate):
				return candidate
		try:
			result = subprocess.run(["which", "flatpak"], capture_output=True, text=True)
			if result.returncode == 0:
				return result.stdout.strip()
		except Exception:
			pass
		return ""

	async def _log_tool_versions(self):
		hash_bin = os.path.join(decky_plugin.DECKY_PLUGIN_DIR, "backend", "hash")
		logger.info(f"Hash binary: {hash_bin} (exists: {os.path.exists(hash_bin)})")

		flatpak = Plugin._find_flatpak(self)
		if not flatpak:
			logger.info("flatpak: not found")
			return

		logger.info(f"flatpak binary: {flatpak}")
		deck_user = os.environ.get("SUDO_USER") or os.environ.get("USER") or "deck"

		try:
			installed = subprocess.run(
				["sudo", "-u", deck_user, flatpak, "list", "--app", "--columns=application"],
				capture_output=True, text=True
			).stdout.splitlines()
		except Exception as e:
			logger.debug(f"Could not list flatpaks: {e}")
			installed = []

		for flatpak_id in ["org.DolphinEmu.dolphin-emu", "io.github.shiiion.primehack"]:
			if flatpak_id not in installed:
				logger.info(f"Flatpak {flatpak_id}: not installed")
				continue
			try:
				result = subprocess.run(
					["sudo", "-u", deck_user, flatpak, "info", flatpak_id],
					capture_output=True, text=True
				)
				version_line = next((l for l in result.stdout.splitlines() if "Version:" in l), None)
				logger.info(f"Flatpak {flatpak_id}: {version_line.strip() if version_line else 'installed (version unknown)'}")
			except Exception as e:
				logger.debug(f"Could not get info for {flatpak_id}: {e}")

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
