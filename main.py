import hashlib
import json
import logging
import math
import os
import subprocess
import zipfile
from typing import List, Optional
import decky_plugin

logging.basicConfig(
	filename="/tmp/emuchievements.log",
	format='[Emuchievements] %(asctime)s %(levelname)s %(message)s',
	filemode='w+',
	force=True
)
logger = logging.getLogger()
logger.setLevel(logging.DEBUG)  # can be changed to logging.DEBUG for debugging issues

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
			with open(os.path.join(decky_plugin.DECKY_PLUGIN_SETTINGS_DIR, "settings.json"), "w") as f:
				json.dump(config, f, indent="\t")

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
