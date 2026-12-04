import { sleep } from "@decky/ui";
import { call, fetchNoCors, toaster } from "@decky/api";
import { rawGameToGame, retroAchievementToSteamAchievement } from "./Mappers";
import Logger from "./logger";
import { EmuchievementsState } from "./hooks/achievementsContext";
import
{
	checkOnlineStatus,
	getAllNonSteamAppIds,
	getAppDetails,
} from "./steam-utils";
import { AllAchievements, GlobalAchievements } from "./SteamTypes";
import { Promise } from "bluebird";
import { format, getTranslateFunc } from "./useTranslations";
import throttledQueue from "throttled-queue";
import { CacheData, CustomIdsOverrides, HASHER_CACHE_VERSION } from "./settings";
import { GameInfoAndUserProgress as Game, GetGameInfoAndUserProgressResponse as GameRaw, GetUserProgressResponse } from "@retroachievements/api";

const DEFAULT_ROM_EXTENSIONS = [
	"zip", "7z", "iso", "bin", "chd", "cue", "img", "a26", "a52", "a78", "lnx", "jag",
	"ngp", "ngc", "elf", "n64", "ndd", "u1", "v64", "z64", "nds", "dmg", "gbc", "gba",
	"gb", "ciso", "cso", "rom", "nes", "fds", "unif", "unf", "32x", "cdi", "gdi", "m3u",
	"gg", "gen", "smd", "sms", "sg", "ecm", "mds", "pbp", "dump", "gz", "mdf", "mrg",
	"prx", "bs", "fig", "sfc", "smc", "swc", "swx", "pc2", "pce", "sgx", "wsc", "ws",
	"md", "gcm", "gcz", "rvz", "wad", "wia", "wbfs", "neo", "col", "int", "vec", "sv",
	"chf", "vb", "min", "d64", "d88", "dsk", "tap", "tzx", "pzx", "scl", "trd", "csw",
	"cas", "mx1", "mx2", "ri", "woz", "nib", "arduboy", "hex", "tic", "wasm", "uze",
	"83p", "83g", "dosz", "3ds", "3dsx", "cia", "cci", "cxi", "cart", "fd", "k7", "m5",
	"m7", "sap", "pgm", "tvc", "2d",
];

function escapeRegexLiteral(value: string): string
{
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildRomRegex(extensions: string[]): RegExp
{
	const normalized = Array.from(
		new Set(
			extensions
				.map((ext) => ext.trim().replace(/^\.+/, "").toLowerCase())
				.filter((ext) => ext.length > 0)
		)
	).sort((a, b) => b.length - a.length);

	const list = normalized.length > 0 ? normalized : DEFAULT_ROM_EXTENSIONS;
	const alts = list.map(escapeRegexLiteral).join("|");
	return new RegExp(`(\\/([^/"])+)+(?!\\.AppImage)(\\.(?:${alts}))(?=["'\\s]|$)`, "i");
}

interface HashRomResult
{
	hashes: string[];
	hinted: boolean;
	unavailable?: boolean;
	timed_out?: boolean;
}

const ARCHIVE_ROM_REGEX = /\.(zip|7z)$/i;

const CACHE_SCHEMA_VERSION = 1;
const USER_PROGRESS_BATCH_SIZE = 80;
const STALE_GAME_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days for silent background stale-while-revalidate
const USER_AGENT = `Emuchievements/${process.env.VERSION} (+https://github.com/EmuDeck/Emuchievements)`;

const flog = (level: "info" | "warn" | "error", message: string) =>
	call<[string, string], void>("log_frontend", level, message).catch(() => {});

const NON_ARCADE_LIBRETRO_CORES = new Set([
	"fceumm", "nestopia", "mesen", "quicknes",
	"snes9x", "snes9x2002", "snes9x2005", "snes9x2010", "bsnes", "bsnes_hd_beta",
	"bsnes_mercury_accuracy", "bsnes_mercury_balanced", "bsnes_mercury_performance", "mesen-s",
	"gambatte", "sameboy", "mgba", "vba_next", "vbam", "gpsp", "gearboy", "tgbdual",
	"mupen64plus_next", "parallel_n64",
	"melonds", "melondsds", "desmume", "desmume2015",
	"citra", "azahar", "dolphin",
	"genesis_plus_gx", "genesis_plus_gx_wide", "picodrive", "blastem", "gearsystem", "smsplus",
	"kronos", "yabause", "yabasanshiro", "beetle_saturn", "mednafen_saturn",
	"beetle_psx", "beetle_psx_hw", "mednafen_psx", "mednafen_psx_hw", "swanstation", "pcsx_rearmed",
	"pcsx2", "lrps2", "ppsspp",
	"beetle_pce", "beetle_pce_fast", "mednafen_pce", "mednafen_pce_fast",
	"beetle_supergrafx", "mednafen_supergrafx", "beetle_pcfx", "mednafen_pcfx",
	"stella", "stella2014", "atari800", "prosystem", "virtualjaguar", "handy", "beetle_lynx", "mednafen_lynx",
	"beetle_ngp", "mednafen_ngp", "race", "neocd",
	"beetle_wswan", "mednafen_wswan", "beetle_vb", "mednafen_vb",
	"opera", "bluemsx", "fmsx", "vice_x64", "vice_x64sc", "puae", "cap32", "fuse",
	"gearcoleco", "freeintv", "vecx", "o2em", "freechaf", "potator", "pokemini",
	"arduous", "wasm4", "tic80", "uzem", "dosbox_pure",
]);

export function shouldTryArcadeHash(rom: string, launchCommand: string): boolean
{
	if (!ARCHIVE_ROM_REGEX.test(rom))
	{
		return false;
	}

	const coreMatch = launchCommand.match(/([a-z0-9_-]+)_libretro/i);
	if (coreMatch && NON_ARCADE_LIBRETRO_CORES.has(coreMatch[1].toLowerCase()))
	{
		return false;
	}

	return true;
}

export interface Manager
{
	state: EmuchievementsState;

	init(): Promise<void>;

	deinit(): Promise<void>;

	refresh(): Promise<void>;
}

export enum StoreCategory
{
	MultiPlayer = 1,
	SinglePlayer = 2,
	CoOp = 9,
	PartialController = 18,
	MMO = 20,
	Achievements = 22,
	SteamCloud = 23,
	SplitScreen = 24,
	CrossPlatformMultiPlayer = 27,
	FullController = 28,
	TradingCards = 29,
	Workshop = 30,
	VRSupport = 31,
	OnlineMultiPlayer = 36,
	LocalMultiPlayer = 37,
	OnlineCoOp = 38,
	LocalCoOp = 392,
	RemotePlayTogether = 44,
	HighQualitySoundtrackAudio = 50
}

export interface CachedProgressSignature
{
	numPossibleAchievements: number;
	possibleScore: number;
	numAchieved: number;
	scoreAchieved: number;
	numAchievedHardcore: number;
	scoreAchievedHardcore: number;
}

export interface CachedAppSummary
{
	game_id: number;
	md5: string;
	title: string;
	image_icon: string;
	console_id?: number;
	console_name?: string;
	achieved: number;
	total: number;
	progress: CachedProgressSignature;
	last_fetched_at: number;
	has_full_cache: boolean;
}

export interface AchievementCacheIndex
{
	version: number;
	username: string;
	last_sync_at: number;
	apps: Record<number, CachedAppSummary>;
}

export interface AchievementsData
{
	game: Game,
	last_updated_at: Date,
	game_id: number,
	md5: string;
}

export interface AchievementsProgress
{
	achieved: number;
	total: number;
	percentage: number;
	scoreAchieved: number;
	possibleScore: number;
	scoreAchievedHardcore: number;
	consoleId: number;
	consoleName: string;
	data: AchievementsData;
}

export interface GameProgressSummary
{
	appId: number;
	displayName: string;
	consoleId: number;
	consoleName: string;
	imageIcon: string;
	achieved: number;
	total: number;
	percentage: number;
	scoreAchieved: number;
	possibleScore: number;
	scoreAchievedHardcore: number;
}

export interface FetchedAchievements
{
	user: AllAchievements,
	global: GlobalAchievements,
	retro?: AchievementsData;
}

interface EnsureHashLibraryResult
{
	ok: boolean;
	source: string;
	count: number;
	error?: string;
}

const loadingFetchedAchievements: FetchedAchievements = {
	user: { loading: true },
	global: { loading: true },
	retro: undefined,
};

function createEmptyCacheIndex(username: string): AchievementCacheIndex
{
	return {
		version: CACHE_SCHEMA_VERSION,
		username,
		last_sync_at: 0,
		apps: {},
	};
}

function computeProgressSignature(game: Game): CachedProgressSignature
{
	const list = Object.values(game?.achievements ?? {});
	let possibleScore = 0;
	let numAchieved = 0;
	let scoreAchieved = 0;
	let numAchievedHardcore = 0;
	let scoreAchievedHardcore = 0;

	for (const achievement of list)
	{
		const points = Number(achievement?.points) || 0;
		possibleScore += points;
		const achievedSoft = Boolean(achievement?.dateEarned || achievement?.dateEarnedHardcore);
		const achievedHard = Boolean(achievement?.dateEarnedHardcore);
		if (achievedSoft)
		{
			numAchieved++;
			scoreAchieved += points;
		}
		if (achievedHard)
		{
			numAchievedHardcore++;
			scoreAchievedHardcore += points;
		}
	}

	return {
		numPossibleAchievements: list.length,
		possibleScore,
		numAchieved,
		scoreAchieved,
		numAchievedHardcore,
		scoreAchievedHardcore,
	};
}

function normalizeRemoteProgress(raw: GetUserProgressResponse[`${number}`]): CachedProgressSignature
{
	return {
		numPossibleAchievements: Number(raw?.NumPossibleAchievements) || 0,
		possibleScore: Number(raw?.PossibleScore) || 0,
		numAchieved: Number(raw?.NumAchieved) || 0,
		scoreAchieved: Number(raw?.ScoreAchieved) || 0,
		numAchievedHardcore: Number(raw?.NumAchievedHardcore) || 0,
		scoreAchievedHardcore: Number(raw?.ScoreAchievedHardcore) || 0,
	};
}

function progressSignaturesEqual(a?: CachedProgressSignature, b?: CachedProgressSignature): boolean
{
	if (!a || !b)
	{
		return false;
	}
	return (
		a.numPossibleAchievements === b.numPossibleAchievements &&
		a.possibleScore === b.possibleScore &&
		a.numAchieved === b.numAchieved &&
		a.scoreAchieved === b.scoreAchieved &&
		a.numAchievedHardcore === b.numAchievedHardcore &&
		a.scoreAchievedHardcore === b.scoreAchievedHardcore
	);
}

function formatProgressSignature(sig: CachedProgressSignature): string
{
	return `${sig.numAchieved}/${sig.numPossibleAchievements} (hc:${sig.numAchievedHardcore}, pts:${sig.scoreAchieved}/${sig.possibleScore}, hcPts:${sig.scoreAchievedHardcore})`;
}

export class AchievementManager implements Manager
{
	private t = getTranslateFunc();

	private _state: EmuchievementsState;

	private disposed = false;

	get state(): EmuchievementsState
	{
		return this._state;
	}

	set state(value: EmuchievementsState)
	{
		this._state = value;
	}

	get globalLoading(): boolean
	{
		return this.state.loadingData.globalLoading;
	}

	set globalLoading(value: boolean)
	{
		this.state.loadingData.globalLoading = value;
	}

	get errored(): boolean
	{
		return this.state.loadingData.errored;
	}

	set errored(value: boolean)
	{
		this.state.loadingData.errored = value;
	}

	get processed(): number
	{
		return this.state.loadingData.processed;
	}

	set processed(value: number)
	{
		this.state.loadingData.processed = value;
	}

	get total(): number
	{
		return this.state.loadingData.total;
	}

	set total(value: number)
	{
		this.state.loadingData.total = value;
	}

	get game(): string
	{
		return this.state.loadingData.game;
	}

	set game(value: string)
	{
		this.state.loadingData.game = value;
	}

	get description(): string
	{
		return this.state.loadingData.description;
	}

	set description(value: string)
	{
		this.state.loadingData.description = value;
	}

	get fetching(): boolean
	{
		return this.state.loadingData.fetching;
	}

	set fetching(value: boolean)
	{
		this.state.loadingData.fetching = value;
	}

	constructor(state: EmuchievementsState)
	{
		this._state = state;
	}

	private cache: CacheData = {
		ids: {},
		custom_ids_overrides: {},
	};

	private cacheIndex: AchievementCacheIndex = createEmptyCacheIndex("");

	private hashLibraryLoaded = false;

	private fallbackHashes: Record<string, number> | null = null;

	private hashLibraryPromise: Promise<boolean> | null = null;

	private romRegex: RegExp = buildRomRegex(DEFAULT_ROM_EXTENSIONS);

	private romRegexLoaded = false;

	private romRegexPromise: Promise<RegExp> | null = null;

	private inFlightLoads = new Map<number, Promise<FetchedAchievements | undefined>>();

	private backgroundRefreshInFlight = new Set<number>();

	private onlineWaitActive = false;

	private get ids()
	{
		return this.cache.ids;
	}

	private set ids(value: Record<number, number | null>)
	{
		this.cache.ids = value;
	}

	private get customIdsOverrides()
	{
		return this.cache.custom_ids_overrides;
	}

	private set customIdsOverrides(value: Record<number, CustomIdsOverrides>)
	{
		this.cache.custom_ids_overrides = value;
	}

	private achievements: Record<number, AchievementsData> = {};

	private userAchievements: Record<number, AllAchievements> = { 0: { loading: false } };

	private globalAchievements: Record<number, GlobalAchievements> = { 0: { loading: false } };

	private loading: Record<number, boolean> = { 0: false };

	private logger: Logger = new Logger("AchievementManager");

	public onAchievementsUpdated?: (appId: number, fetched: FetchedAchievements) => void;

	private throttle = throttledQueue(2, 1000, true);

	private getMappedGameId(appId: number): number | null | undefined
	{
		const override = this.customIdsOverrides?.[appId];
		if (override && typeof override.retro_achivement_game_id === "number" && override.retro_achivement_game_id > 0)
		{
			return override.retro_achivement_game_id;
		}
		if (typeof this.ids?.[appId] === "number" && this.ids[appId]! > 0)
		{
			return this.ids[appId];
		}
		if (this.ids?.[appId] === null)
		{
			return null;
		}
		return undefined;
	}

	private getMappedHash(appId: number): string
	{
		return this.customIdsOverrides?.[appId]?.hash || this.cacheIndex.apps[appId]?.md5 || "";
	}

	public getCachedAchievements(appId: number): FetchedAchievements | undefined
	{
		const user = this.userAchievements[appId];
		const global = this.globalAchievements[appId];
		const retro = this.achievements[appId];
		if (user?.data && global?.data && retro)
		{
			return { user, global, retro };
		}
		return undefined;
	}

	public clearRuntimeCache()
	{
		this.userAchievements = { 0: { loading: false } };
		this.globalAchievements = { 0: { loading: false } };
		this.loading = { 0: false };
		this.achievements = {};
		this.inFlightLoads.clear();
		this.backgroundRefreshInFlight.clear();
	}

	public clearRuntimeCacheForAppId(appId: number)
	{
		delete this.achievements[appId];
		delete this.userAchievements[appId];
		delete this.globalAchievements[appId];
		delete this.loading[appId];
		this.inFlightLoads.delete(appId);
		this.backgroundRefreshInFlight.delete(appId);
	}

	public clearCache()
	{
		this.clearRuntimeCache();

		this.ids = {};
		this.customIdsOverrides = {};
		this.cache.hasher_version = HASHER_CACHE_VERSION;
		this.cacheIndex = createEmptyCacheIndex(this.state.settings.retroachievements.username || "");
		this.hashLibraryLoaded = false;
		this.fallbackHashes = null;
		void call<[boolean], boolean>("clear_achievement_cache", false).catch((e) =>
			this.logger.error("Failed clearing persistent achievement cache", e)
		);
		this._state.notifyUpdate();
	}

	public clearCacheForAppId(appId: number)
	{
		const gameId = this.getMappedGameId(appId);
		this.clearRuntimeCacheForAppId(appId);

		delete this.ids[appId];
		delete this.customIdsOverrides[appId];
		delete this.cacheIndex.apps[appId];
		void this.saveAchievementIndex();
		if (typeof gameId === "number" && gameId > 0)
		{
			void call<[number], boolean>("delete_cached_game", gameId).catch(() => {});
		}
	}

	public async saveCache()
	{
		this.state.settings.data.cache = this.cache;
		await this.state.settings.writeSettings();
	}

	public async loadCache()
	{
		await this.state.settings.readSettings();
		this.cache = this.state.settings.cache ?? {
			ids: {},
			custom_ids_overrides: {},
			hasher_version: HASHER_CACHE_VERSION,
		};
		if (!this.cache.ids)
		{
			this.cache.ids = {};
		}
		if (!this.cache.custom_ids_overrides)
		{
			this.cache.custom_ids_overrides = {};
		}

		// One-time migration when upgrading the backend hasher: clear previously
		// unmatched (null) entries so newly supported formats (.cso, createdvd .chd,
		// .gcm, etc.) are automatically re-scanned while preserving all matched games
		// and manual overrides.
		const prevHasherVersion = this.cache.hasher_version ?? 1;
		if (prevHasherVersion < HASHER_CACHE_VERSION)
		{
			let cleared = 0;
			for (const [appIdStr, gameId] of Object.entries(this.cache.ids))
			{
				const appId = Number.parseInt(appIdStr, 10);
				if (!Number.isFinite(appId))
				{
					continue;
				}
				const override = this.cache.custom_ids_overrides[appId];
				const hasValidOverride =
					typeof override?.retro_achivement_game_id === "number" &&
					override.retro_achivement_game_id > 0;

				if (gameId === null && !hasValidOverride)
				{
					delete this.cache.ids[appId];
					if (override && override.retro_achivement_game_id === null)
					{
						delete this.cache.custom_ids_overrides[appId];
					}
					cleared++;
				}
			}
			for (const [appIdStr, override] of Object.entries(this.cache.custom_ids_overrides))
			{
				const appId = Number.parseInt(appIdStr, 10);
				if (!Number.isFinite(appId))
				{
					continue;
				}
				if (override && override.retro_achivement_game_id === null)
				{
					delete this.cache.custom_ids_overrides[appId];
					if (this.cache.ids[appId] === null)
					{
						delete this.cache.ids[appId];
					}
					cleared++;
				}
			}
			this.cache.hasher_version = HASHER_CACHE_VERSION;
			await this.saveCache();
			flog(
				"info",
				`Hasher cache migrated (v${prevHasherVersion} -> v${HASHER_CACHE_VERSION}): cleared ${cleared} previously unmatched entries for automatic rescan`
			);
		}
	}

	private async ensureRomRegex(): Promise<RegExp>
	{
		if (this.romRegexLoaded)
		{
			return this.romRegex;
		}
		if (this.romRegexPromise)
		{
			return this.romRegexPromise;
		}
		this.romRegexPromise = (async (): Promise<RegExp> =>
		{
			try
			{
				const exts = await call<[], string[]>("get_supported_extensions");
				if (Array.isArray(exts) && exts.length > 0)
				{
					this.romRegex = buildRomRegex(exts);
					flog("info", `Built dynamic ROM regex from ${exts.length} backend extensions`);
				}
			} catch (e: any)
			{
				flog("warn", `Could not fetch backend extensions; using default list (${e?.message ?? String(e)})`);
			} finally
			{
				this.romRegexLoaded = true;
			}
			return this.romRegex;
		})();
		try
		{
			return await this.romRegexPromise;
		} finally
		{
			this.romRegexPromise = null;
		}
	}

	private async loadAchievementIndex(): Promise<void>
	{
		const username = this.state.settings.retroachievements.username || "";
		try
		{
			const raw = await call<[], AchievementCacheIndex | null>("get_cache_index");
			if (
				raw &&
				raw.version === CACHE_SCHEMA_VERSION &&
				typeof raw.apps === "object" &&
				raw.apps !== null
			)
			{
				if (username && raw.username && raw.username.toLowerCase() !== username.toLowerCase())
				{
					flog("info", `Cache username mismatch (cached=${raw.username}, current=${username}); resetting persistent cache`);
					this.cacheIndex = createEmptyCacheIndex(username);
					await call<[boolean], boolean>("clear_achievement_cache", true).catch(() => {});
					return;
				}
				const normalizedApps: Record<number, CachedAppSummary> = {};
				for (const [k, v] of Object.entries(raw.apps))
				{
					const appId = Number.parseInt(k, 10);
					if (Number.isFinite(appId) && v && typeof v.game_id === "number")
					{
						normalizedApps[appId] = v;
					}
				}
				this.cacheIndex = {
					version: CACHE_SCHEMA_VERSION,
					username: raw.username || username,
					last_sync_at: Number(raw.last_sync_at) || 0,
					apps: normalizedApps,
				};
				flog("info", `Hydrated persistent cache index: ${Object.keys(normalizedApps).length} apps (last_sync_at=${this.cacheIndex.last_sync_at})`);
				return;
			}
		} catch (e: any)
		{
			flog("warn", `Failed loading persistent cache index: ${e?.message ?? String(e)}`);
		}
		this.cacheIndex = createEmptyCacheIndex(username);
	}

	private async saveAchievementIndex(): Promise<void>
	{
		try
		{
			await call<[AchievementCacheIndex], boolean>("save_cache_index", this.cacheIndex);
		} catch (e: any)
		{
			flog("error", `Failed saving persistent cache index: ${e?.message ?? String(e)}`);
		}
	}

	private async ensureHashLibrary(force = false): Promise<boolean>
	{
		if (!force && (this.hashLibraryLoaded || this.fallbackHashes !== null))
		{
			return true;
		}
		if (!force && this.hashLibraryPromise)
		{
			return this.hashLibraryPromise;
		}

		const work = (async (): Promise<boolean> =>
		{
			try
			{
				const res = await call<[boolean, string], EnsureHashLibraryResult>(
					"ensure_hashlibrary",
					force,
					USER_AGENT
				);
				if (res?.ok)
				{
					this.hashLibraryLoaded = true;
					this.fallbackHashes = null;
					flog("info", `Hash library ready via backend (source=${res.source}, count=${res.count})`);
					return true;
				}
				flog("warn", `Backend hashlibrary unavailable (${res?.error ?? "unknown"}), falling back to frontend fetch`);
			} catch (e: any)
			{
				flog("warn", `Backend ensure_hashlibrary threw (${e?.message ?? String(e)}), falling back to frontend fetch`);
			}

			try
			{
				const response = await fetchNoCors("https://retroachievements.org/dorequest.php?r=hashlibrary", {
					headers: { "User-Agent": USER_AGENT },
				});
				if (response.ok)
				{
					const body = await response.text();
					this.fallbackHashes = (
						JSON.parse(body.toLowerCase()) as { md5list: Record<string, number>; }
					).md5list;
					this.hashLibraryLoaded = true;
					flog("info", `Hash library loaded via frontend fallback (${Object.keys(this.fallbackHashes).length} hashes)`);
					return true;
				}
			} catch (e: any)
			{
				flog("error", `Frontend hashlibrary fallback failed: ${e?.message ?? String(e)}`);
			}
			return false;
		})();

		if (!force)
		{
			this.hashLibraryPromise = work;
		}
		try
		{
			return await work;
		} finally
		{
			if (this.hashLibraryPromise === work)
			{
				this.hashLibraryPromise = null;
			}
		}
	}

	private async lookupHash(md5: string): Promise<number | undefined>
	{
		if (!md5)
		{
			return undefined;
		}
		if (this.fallbackHashes)
		{
			return this.fallbackHashes[md5.toLowerCase()];
		}
		const id = await call<[string], number | null>("lookup_hash", md5);
		return typeof id === "number" && id > 0 ? id : undefined;
	}

	private async lookupGameIdHash(gameId: number): Promise<string | undefined>
	{
		if (!gameId || gameId <= 0)
		{
			return undefined;
		}
		if (this.fallbackHashes)
		{
			return Object.keys(this.fallbackHashes).find((md5) => this.fallbackHashes![md5] === gameId);
		}
		const md5 = await call<[number], string | null>("lookup_game_id_hash", gameId);
		return typeof md5 === "string" && md5.length > 0 ? md5 : undefined;
	}

	private async resolveAppMapping(app_id: number, forceRehash = false): Promise<{ gameId: number | null; hash: string; dirty: boolean; }>
	{
		const existingOverride = this.customIdsOverrides[app_id];
		if (!forceRehash && existingOverride && typeof existingOverride.retro_achivement_game_id === "number" && existingOverride.retro_achivement_game_id > 0)
		{
			const gameId = existingOverride.retro_achivement_game_id;
			let dirty = false;
			if (this.ids[app_id] !== gameId)
			{
				this.ids[app_id] = gameId;
				dirty = true;
			}
			let hash = existingOverride.hash || "";
			if (!hash && (this.hashLibraryLoaded || this.fallbackHashes))
			{
				const resolvedHash = await this.lookupGameIdHash(gameId);
				if (resolvedHash)
				{
					hash = resolvedHash;
					existingOverride.hash = resolvedHash;
					dirty = true;
				}
			}
			return { gameId, hash, dirty };
		}

		const shortcut = await getAppDetails(app_id);
		this.logger.debug(`${app_id} shortcut: `, shortcut);
		if (!shortcut)
		{
			const dirty = this.ids[app_id] !== null;
			this.ids[app_id] = null;
			return { gameId: null, hash: "", dirty };
		}

		const launchCommand = `${shortcut.strShortcutExe} ${shortcut.strShortcutLaunchOptions}`;
		this.logger.debug(`${app_id} launchCommand: `, launchCommand);
		const romPattern = await this.ensureRomRegex();
		const rom = launchCommand?.match(romPattern)?.[0];
		this.logger.debug(`${app_id} rom: `, rom);

		if (!rom)
		{
			const dirty = this.ids[app_id] !== null;
			this.ids[app_id] = null;
			return { gameId: null, hash: "", dirty };
		}

		await this.ensureHashLibrary(false);

		let md5 = "";
		let gameId: number | undefined = undefined;
		let romUnavailable = false;
		let romTimedOut = false;

		if (shouldTryArcadeHash(rom, launchCommand))
		{
			const arcadeMd5 = await call<[string], string>("hash_arcade", rom);
			this.logger.debug(`${app_id} arcade md5: `, arcadeMd5);
			if (arcadeMd5)
			{
				const arcadeGameId = await this.lookupHash(arcadeMd5);
				if (arcadeGameId)
				{
					const isConsoleArchive = await call<[string], boolean>("is_console_archive", rom);
					this.logger.debug(`${app_id} is_console_archive: `, isConsoleArchive);
					if (!isConsoleArchive)
					{
						md5 = arcadeMd5;
						gameId = arcadeGameId;
					}
				}
			}
		}

		if (!gameId)
		{
			const checkedHashes = new Set<string>();
			const tryCandidates = async (candidates: string[]): Promise<void> =>
			{
				for (const candidate of candidates)
				{
					if (!candidate || checkedHashes.has(candidate))
					{
						continue;
					}
					checkedHashes.add(candidate);
					if (!md5)
					{
						md5 = candidate;
					}
					const foundId = await this.lookupHash(candidate);
					if (foundId)
					{
						md5 = candidate;
						gameId = foundId;
						return;
					}
				}
			};

			const hintedRes = await call<[string, string, boolean], HashRomResult>("hash_rom", rom, launchCommand, true);
			this.logger.debug(`${app_id} hash_rom (hinted=${hintedRes?.hinted}, unavailable=${hintedRes?.unavailable}, timed_out=${hintedRes?.timed_out}): `, hintedRes?.hashes);
			if (hintedRes?.unavailable)
			{
				romUnavailable = true;
			} else if (hintedRes?.timed_out)
			{
				romTimedOut = true;
			} else
			{
				await tryCandidates(hintedRes?.hashes ?? []);

				// If a console hint did not yield a known RA game, retry with full auto-iteration
				if (!gameId && hintedRes?.hinted)
				{
					const fallbackRes = await call<[string, string, boolean], HashRomResult>("hash_rom", rom, launchCommand, false);
					this.logger.debug(`${app_id} hash_rom fallback candidates: `, fallbackRes?.hashes);
					if (fallbackRes?.unavailable)
					{
						romUnavailable = true;
					} else if (fallbackRes?.timed_out)
					{
						romTimedOut = true;
					} else
					{
						await tryCandidates(fallbackRes?.hashes ?? []);
					}
				}
			}
		}

		if (romUnavailable)
		{
			flog("warn", `Skipping cache update for app ${app_id} ("${shortcut.strDisplayName}"): ROM not accessible at ${rom}`);
			return { gameId: null, hash: "", dirty: false };
		}

		if (romTimedOut)
		{
			flog("warn", `Skipping cache update for app ${app_id} ("${shortcut.strDisplayName}"): ROM hashing timed out at ${rom}`);
			return { gameId: null, hash: "", dirty: false };
		}

		if (!this.customIdsOverrides[app_id])
		{
			this.customIdsOverrides[app_id] = {
				name: shortcut.strDisplayName,
				retro_achivement_game_id: null,
			};
		}

		if (!md5 || !gameId)
		{
			this.ids[app_id] = null;
			return { gameId: null, hash: md5 || "", dirty: true };
		}

		flog("info", `Matched app ${app_id} ("${shortcut.strDisplayName}") -> RA game ${gameId} (md5=${md5})`);
		this.ids[app_id] = gameId;
		this.customIdsOverrides[app_id].name = shortcut.strDisplayName;
		this.customIdsOverrides[app_id].retro_achivement_game_id = gameId;
		this.customIdsOverrides[app_id].hash = md5;
		return { gameId, hash: md5, dirty: true };
	}

	private async fetchUserProgressBatch(gameIds: number[]): Promise<Record<number, CachedProgressSignature> | null>
	{
		if (gameIds.length === 0)
		{
			return {};
		}

		const settings = this.state.settings;
		const uniqueIds = Array.from(new Set(gameIds.filter((id) => typeof id === "number" && id > 0)));
		const progressMap: Record<number, CachedProgressSignature> = {};

		for (let i = 0; i < uniqueIds.length; i += USER_PROGRESS_BATCH_SIZE)
		{
			const chunk = uniqueIds.slice(i, i + USER_PROGRESS_BATCH_SIZE);
			const url =
				`https://retroachievements.org/API/API_GetUserProgress.php` +
				`?z=${encodeURIComponent(settings.retroachievements.username)}` +
				`&y=${encodeURIComponent(settings.retroachievements.api_key)}` +
				`&u=${encodeURIComponent(settings.retroachievements.username)}` +
				`&i=${chunk.join(",")}`;

			let retry = 0;
			let sleep_ms = 2000;
			let chunkSucceeded = false;

			while (retry < 5)
			{
				if (retry > 0)
				{
					await sleep(sleep_ms);
					sleep_ms *= 2;
				}
				const response = await this.throttle(async () =>
					await fetchNoCors(url, {
						headers: { "User-Agent": USER_AGENT },
					})
				);
				if (response.status === 429 || response.status === 504 || response.status === 500)
				{
					flog("warn", `API_GetUserProgress returned ${response.status}, retrying (${retry + 1}/5)`);
					retry++;
					continue;
				}
				if (response.status === 200)
				{
					const body = await response.text();
					const parsed = JSON.parse(body) as GetUserProgressResponse;
					if (parsed && typeof parsed === "object")
					{
						for (const [gidStr, entry] of Object.entries(parsed))
						{
							const gid = Number.parseInt(gidStr, 10);
							if (Number.isFinite(gid) && entry)
							{
								progressMap[gid] = normalizeRemoteProgress(entry);
							}
						}
					}
					chunkSucceeded = true;
					break;
				}
				flog("error", `API_GetUserProgress unexpected HTTP status ${response.status}`);
				return null;
			}

			if (!chunkSucceeded)
			{
				flog("error", "API_GetUserProgress exceeded maximum retries");
				return null;
			}
		}

		return progressMap;
	}

	private async fetchGameFromRA(app_id: number, game_id: number, hash: string): Promise<AchievementsData | undefined>
	{
		const settings = this.state.settings;
		const url =
			`https://retroachievements.org/API/API_GetGameInfoAndUserProgress.php` +
			`?z=${encodeURIComponent(settings.retroachievements.username)}` +
			`&y=${encodeURIComponent(settings.retroachievements.api_key)}` +
			`&u=${encodeURIComponent(settings.retroachievements.username)}` +
			`&g=${game_id}`;

		let retry = 0;
		let sleep_ms = 2000;
		while (retry < 5)
		{
			if (retry > 0)
			{
				await sleep(sleep_ms);
				sleep_ms *= 2;
			}
			const response = await this.throttle(async () =>
				await fetchNoCors(url, {
					headers: { "User-Agent": USER_AGENT },
				})
			);
			if (response.status === 429 || response.status === 504 || response.status === 500)
			{
				this.logger.debug(`response status was ${response.status}, retrying`, retry);
				flog("warn", `API_GetGameInfoAndUserProgress(g=${game_id}) status ${response.status}, retry ${retry + 1}/5`);
				retry++;
			} else if (response.status === 200)
			{
				const body = await response.text();
				const rawGame = JSON.parse(body) as GameRaw;
				const mappedGame = rawGameToGame(rawGame);
				const progress = computeProgressSignature(mappedGame);
				const now = Date.now();
				const hasAchievements = progress.numPossibleAchievements > 0;

				const result: AchievementsData = {
					game_id,
					game: mappedGame,
					md5: hash,
					last_updated_at: new Date(now),
				};

				this.cacheIndex.username = settings.retroachievements.username || this.cacheIndex.username;
				this.cacheIndex.apps[app_id] = {
					game_id,
					md5: hash,
					title: mappedGame?.title || this.customIdsOverrides?.[app_id]?.name || "",
					image_icon: mappedGame?.imageIcon || "",
					console_id: Number(mappedGame?.consoleId) || 0,
					console_name: mappedGame?.consoleName || "",
					achieved: progress.numAchieved,
					total: progress.numPossibleAchievements,
					progress,
					last_fetched_at: now,
					has_full_cache: hasAchievements,
				};

				if (!hasAchievements)
				{
					this.clearRuntimeCacheForAppId(app_id);
					return undefined;
				}

				await call<[number, any], boolean>("save_cached_game", game_id, {
					game_id: result.game_id,
					md5: result.md5,
					last_updated_at: result.last_updated_at.toISOString(),
					game: result.game,
				}).catch((e) => flog("warn", `Failed persisting game ${game_id}: ${e?.message ?? String(e)}`));

				this.achievements[app_id] = result;
				return result;
			} else
			{
				this.logger.debug(`gameResponse: status ${response.status}`);
				throw new Error(`${response.status}`);
			}
		}
		throw new Error("Maximum retries exceeded");
	}

	private async loadCachedGameFromDisk(app_id: number, game_id: number): Promise<AchievementsData | undefined>
	{
		try
		{
			const raw = await call<[number], any>("get_cached_game", game_id);
			if (!raw || !raw.game || !raw.game.achievements || Object.keys(raw.game.achievements).length === 0)
			{
				return undefined;
			}
			const data: AchievementsData = {
				game_id: Number(raw.game_id) || game_id,
				md5: typeof raw.md5 === "string" ? raw.md5 : this.getMappedHash(app_id),
				last_updated_at: new Date(raw.last_updated_at || Date.now()),
				game: raw.game as Game,
			};
			return data;
		} catch (e: any)
		{
			flog("warn", `Disk cache read failed for app ${app_id} (game ${game_id}): ${e?.message ?? String(e)}`);
			return undefined;
		}
	}

	public async getAchievementsForGame(app_id: number): Promise<AchievementsData | undefined>
	{
		const mapped = this.getMappedGameId(app_id);
		if (mapped === null)
		{
			return undefined;
		}

		let gameId: number | null = typeof mapped === "number" ? mapped : null;
		let hash = this.getMappedHash(app_id);

		if (!gameId)
		{
			const resolved = await this.resolveAppMapping(app_id, false);
			gameId = resolved.gameId;
			hash = resolved.hash;
			if (resolved.dirty)
			{
				await this.saveCache();
			}
		}

		if (typeof gameId === "number" && gameId > 0)
		{
			return await this.fetchGameFromRA(app_id, gameId, hash);
		}
		return undefined;
	}

	processRetroAchievements(retro: AchievementsData): FetchedAchievements
	{
		if (!retro?.game?.achievements || Object.values(retro.game.achievements).length === 0)
		{
			return loadingFetchedAchievements;
		}

		const { achievements, numDistinctPlayersCasual } = retro.game;

		const defaultAchievements: AllAchievements = {
			data: { achieved: {}, hidden: {}, unachieved: {} },
			loading: false,
		};

		const defaultGlobalAchievements: GlobalAchievements = {
			data: {},
			loading: false,
		};

		const { user, global } = Object.entries(achievements)
			.reduce((result, [_, achievement]) =>
			{
				this.logger.debug("Achievement: ", achievement);
				const steam = retroAchievementToSteamAchievement(achievement, retro.game);

				if (result.user.data && result.global.data)
				{
					steam.bAchieved ?
						result.user.data.achieved[steam.strID] = steam :
						result.user.data.unachieved[steam.strID] = steam;

					result.global.data[steam.strID] = ((achievement.numAwarded || 0) / (numDistinctPlayersCasual || 1)) * 100.0;
				}

				return result;
			}, { user: defaultAchievements, global: defaultGlobalAchievements });

		return {
			user,
			global,
			retro,
		};
	}

	private commitFetchedToMemory(app_id: number, result: FetchedAchievements): void
	{
		if (result?.retro && result.retro.game_id)
		{
			this.achievements[app_id] = result.retro;
			this.ids[app_id] = result.retro.game_id;
		}
		this.userAchievements[app_id] = result.user;
		this.globalAchievements[app_id] = result.global;
		this.loading[app_id] = false;

		if (result?.retro && result.user?.data)
		{
			try { this.onAchievementsUpdated?.(app_id, result); } catch (_) {}
			if (appDetailsStore?.GetAppData?.(app_id)?.details?.achievements)
			{
				try { appDetailsStore.GetAchievements(app_id); } catch (_) {}
			}
		}
	}

	private loadAchievementsForApp(app_id: number, options: { bypassDiskCache?: boolean; persistIndex?: boolean; } = {}): Promise<FetchedAchievements | undefined>
	{
		const { bypassDiskCache = false, persistIndex = true } = options;

		if (!bypassDiskCache)
		{
			const ram = this.getCachedAchievements(app_id);
			if (ram)
			{
				return Promise.resolve(ram);
			}
			const existing = this.inFlightLoads.get(app_id);
			if (existing)
			{
				return existing;
			}
		}

		this.loading[app_id] = true;
		const loadPromise = (async (): Promise<FetchedAchievements | undefined> =>
		{
			try
			{
				const mappedGameId = this.getMappedGameId(app_id);

				// Fast path: lazy load from per-game disk cache (0 network calls, works offline!)
				if (!bypassDiskCache && typeof mappedGameId === "number" && mappedGameId > 0)
				{
					const diskRetro = await this.loadCachedGameFromDisk(app_id, mappedGameId);
					if (diskRetro)
					{
						const processed = this.processRetroAchievements(diskRetro);
						this.commitFetchedToMemory(app_id, processed);
						this._state.notifyUpdate();

						// Silent stale-while-revalidate for old global % / description edits
						const summary = this.cacheIndex.apps[app_id];
						if (
							summary &&
							summary.last_fetched_at > 0 &&
							(Date.now() - summary.last_fetched_at) > STALE_GAME_TTL_MS &&
							!this.backgroundRefreshInFlight.has(app_id)
						)
						{
							this.backgroundRefreshInFlight.add(app_id);
							void (async () =>
							{
								try
								{
									if (await checkOnlineStatus() && await this.state.loggedIn)
									{
										flog("info", `Stale-while-revalidate triggered for app ${app_id} (game ${mappedGameId})`);
										await this.refreshSingleApp(app_id);
									}
								} catch (_)
								{
									// Ignore background refresh errors; cached data is already displayed
								} finally
								{
									this.backgroundRefreshInFlight.delete(app_id);
								}
							})();
						}

						return processed;
					}
				}

				// Network path
				if (mappedGameId === null)
				{
					this.loading[app_id] = false;
					return undefined;
				}

				if (!(await checkOnlineStatus()) || !(await this.state.loggedIn))
				{
					this.loading[app_id] = false;
					return undefined;
				}

				const retro = await this.getAchievementsForGame(app_id);
				const result: FetchedAchievements = retro && retro.game?.achievements
					? this.processRetroAchievements(retro)
					: loadingFetchedAchievements;

				this.commitFetchedToMemory(app_id, result);
				if (persistIndex && this.cacheIndex.apps[app_id])
				{
					await this.saveAchievementIndex();
					await this.syncSteamProgressCache([app_id]);
				}
				this._state.notifyUpdate();
				return result;
			} catch (e: any)
			{
				this.loading[app_id] = false;
				this.logger.error(e, `Failed loading achievements for app ${app_id}`);
				flog("error", `Failed loading achievements for app ${app_id}: ${e?.message ?? String(e)}`);
				return undefined;
			}
		})();

		this.inFlightLoads.set(app_id, loadPromise);
		loadPromise.finally(() =>
		{
			if (this.inFlightLoads.get(app_id) === loadPromise)
			{
				this.inFlightLoads.delete(app_id);
			}
		});
		return loadPromise;
	}

	fetchAchievements(app_id: number): FetchedAchievements
	{
		const ram = this.getCachedAchievements(app_id);
		if (ram)
		{
			return ram;
		}
		if (this.loading[app_id])
		{
			return loadingFetchedAchievements;
		}
		if (this.getMappedGameId(app_id) === null)
		{
			return { user: { loading: false }, global: { loading: false }, retro: undefined };
		}
		void this.loadAchievementsForApp(app_id);
		return loadingFetchedAchievements;
	}

	fetchAchievementsProgress(app_id: number): AchievementsProgress | undefined
	{
		const ram = this.getCachedAchievements(app_id);
		if (ram?.user?.data && ram.retro)
		{
			const achieved = Object.keys(ram.user.data.achieved).length;
			const total = achieved + Object.keys(ram.user.data.unachieved).length;
			if (total > 0)
			{
				const summary = this.cacheIndex.apps[app_id];
				const sig = computeProgressSignature(ram.retro.game);
				return {
					achieved,
					total,
					percentage: (achieved / total) * 100,
					scoreAchieved: sig.scoreAchieved,
					possibleScore: sig.possibleScore,
					scoreAchievedHardcore: sig.scoreAchievedHardcore,
					consoleId: Number(ram.retro.game?.consoleId) || summary?.console_id || 0,
					consoleName: ram.retro.game?.consoleName || summary?.console_name || "",
					data: ram.retro,
				};
			}
		}

		// Serve synchronously from lightweight persistent index without triggering disk/network loads!
		const summary = this.cacheIndex.apps[app_id];
		if (summary && summary.total > 0)
		{
			return {
				achieved: summary.achieved,
				total: summary.total,
				percentage: (summary.achieved / summary.total) * 100,
				scoreAchieved: summary.progress?.scoreAchieved ?? 0,
				possibleScore: summary.progress?.possibleScore ?? 0,
				scoreAchievedHardcore: summary.progress?.scoreAchievedHardcore ?? 0,
				consoleId: summary.console_id ?? 0,
				consoleName: summary.console_name ?? "",
				data: {
					game_id: summary.game_id,
					md5: summary.md5,
					last_updated_at: new Date(summary.last_fetched_at || Date.now()),
					game: {
						title: summary.title,
						imageIcon: summary.image_icon,
						consoleId: summary.console_id ?? 0,
						consoleName: summary.console_name ?? "",
					} as unknown as Game,
				},
			};
		}

		return undefined;
	}

	getGamesWithAchievements(): GameProgressSummary[]
	{
		const appIds = new Set<number>();
		for (const key of Object.keys(this.cacheIndex.apps))
		{
			const id = Number.parseInt(key, 10);
			if (Number.isFinite(id))
			{
				appIds.add(id);
			}
		}
		for (const key of Object.keys(this.achievements))
		{
			const id = Number.parseInt(key, 10);
			if (Number.isFinite(id))
			{
				appIds.add(id);
			}
		}

		const items: GameProgressSummary[] = [];
		for (const appId of appIds)
		{
			const overview = appStore?.GetAppOverviewByAppID?.(appId);
			if (!overview)
			{
				continue;
			}
			const progress = this.fetchAchievementsProgress(appId);
			if (!progress || progress.total <= 0)
			{
				continue;
			}
			items.push({
				appId,
				displayName: overview.display_name || progress.data.game?.title || String(appId),
				consoleId: progress.consoleId,
				consoleName: progress.consoleName,
				imageIcon: progress.data.game?.imageIcon || "",
				achieved: progress.achieved,
				total: progress.total,
				percentage: progress.percentage,
				scoreAchieved: progress.scoreAchieved,
				possibleScore: progress.possibleScore,
				scoreAchievedHardcore: progress.scoreAchievedHardcore,
			});
		}

		items.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }));
		return items;
	}

	async fetchAchievementsAsync(app_id: number): Promise<FetchedAchievements | undefined>
	{
		return await this.loadAchievementsForApp(app_id);
	}

	public async refreshSingleApp(app_id: number): Promise<void>
	{
		const mapped = this.getMappedGameId(app_id);
		if (mapped === null)
		{
			return;
		}
		if (!(await checkOnlineStatus()) || !(await this.state.loggedIn))
		{
			flog("info", `Skipping live refresh for app ${app_id} (offline or not logged in); keeping cached data`);
			return;
		}
		flog("info", `Refreshing single app ${app_id} (game_id=${mapped ?? "unmapped"})`);
		this.clearRuntimeCacheForAppId(app_id);
		await this.loadAchievementsForApp(app_id, { bypassDiskCache: true, persistIndex: true });
	}

	public reprocessLoadedAchievements(): void
	{
		for (const [appIdStr, retro] of Object.entries(this.achievements))
		{
			const appId = Number.parseInt(appIdStr, 10);
			if (!Number.isFinite(appId) || !retro?.game?.achievements)
			{
				continue;
			}
			const result = this.processRetroAchievements(retro);
			this.commitFetchedToMemory(appId, result);
		}
		this._state.notifyUpdate();
	}

	public async applyCustomOverridesUpdates(modifiedAppIds: number[]): Promise<void>
	{
		if (modifiedAppIds.length === 0)
		{
			return;
		}
		this.cache = this.state.settings.data.cache;
		const toRefresh: number[] = [];

		for (const appId of modifiedAppIds)
		{
			const override = this.customIdsOverrides[appId];
			const newGameId = override?.retro_achivement_game_id ?? null;
			this.ids[appId] = newGameId;
			this.clearRuntimeCacheForAppId(appId);
			delete this.cacheIndex.apps[appId];
			if (typeof newGameId === "number" && newGameId > 0)
			{
				toRefresh.push(appId);
			}
		}

		await this.saveAchievementIndex();
		this._state.notifyUpdate();

		if (toRefresh.length > 0 && await checkOnlineStatus() && await this.state.loggedIn)
		{
			await Promise.map(toRefresh, async (appId) =>
			{
				await this.loadAchievementsForApp(appId, { bypassDiskCache: true, persistIndex: false });
			}, { concurrency: 4 });
			await this.saveAchievementIndex();
			await this.syncSteamProgressCache(toRefresh);
			this._state.notifyUpdate();
		}
	}

	private async syncSteamProgressCache(appIds?: number[]): Promise<void>
	{
		try
		{
			if (typeof appAchievementProgressCache === "undefined" || !appAchievementProgressCache)
			{
				return;
			}
			if (!appAchievementProgressCache.m_achievementProgress)
			{
				await appAchievementProgressCache.RequestCacheUpdate();
			}
			const mapCache = appAchievementProgressCache.m_achievementProgress?.mapCache;
			if (!mapCache)
			{
				return;
			}

			const targetIds = appIds ?? Object.keys(this.cacheIndex.apps).map((id) => Number.parseInt(id, 10));
			const now = Date.now();
			let updated = 0;

			for (const appId of targetIds)
			{
				const summary = this.cacheIndex.apps[appId];
				if (!summary || summary.total <= 0)
				{
					continue;
				}
				const nAchieved = summary.achieved;
				const nTotal = summary.total;
				const percentage = (nAchieved / nTotal) * 100;
				const existing = mapCache.get(appId);
				if (
					existing &&
					existing.unlocked === nAchieved &&
					existing.total === nTotal &&
					existing.all_unlocked === (nAchieved === nTotal)
				)
				{
					continue;
				}
				mapCache.set(appId, {
					all_unlocked: nAchieved === nTotal,
					appid: appId,
					cache_time: now,
					percentage,
					total: nTotal,
					unlocked: nAchieved,
				});
				updated++;
			}

			if (updated > 0)
			{
				await appAchievementProgressCache.SaveCacheFile();
				flog("info", `Updated Steam appAchievementProgressCache for ${updated} apps (single flush)`);
			}
		} catch (e: any)
		{
			flog("warn", `Failed updating Steam appAchievementProgressCache: ${e?.message ?? String(e)}`);
		}
	}

	private async waitForNonSteamAppIds(): Promise<number[]>
	{
		const hasCachedApps = Object.keys(this.cacheIndex.apps).length > 0 || Object.keys(this.ids).length > 0;
		for (let attempt = 0; attempt < 12; attempt++)
		{
			try
			{
				if (collectionStore?.deckDesktopApps?.apps)
				{
					const appIds = await getAllNonSteamAppIds();
					if (appIds.length > 0 || !hasCachedApps || attempt >= 6)
					{
						return appIds;
					}
				}
			} catch (_) {}
			await sleep(250);
		}
		try
		{
			return await getAllNonSteamAppIds();
		} catch (_)
		{
			return [];
		}
	}

	async refreshAchievements(options: { forceFull?: boolean; } = {}): Promise<void>
	{
		const { forceFull = false } = options;
		const startTime = Date.now();

		try
		{
			this.errored = false;
			if (!await checkOnlineStatus())
			{
				flog("warn", "refreshAchievements skipped: offline");
				throw new Error("No Internet");
			}
			if (!(await this.state.loggedIn))
			{
				toaster.toast({
					title: this.t("title"),
					body: this.t("noLogin"),
				});
				return;
			}
			if (this.globalLoading)
			{
				return;
			}

			const username = this.state.settings.retroachievements.username || "";
			if (this.cacheIndex.username && username && this.cacheIndex.username.toLowerCase() !== username.toLowerCase())
			{
				flog("info", `Account changed (${this.cacheIndex.username} -> ${username}); clearing achievement cache`);
				this.clearRuntimeCache();
				this.cacheIndex = createEmptyCacheIndex(username);
				await call<[boolean], boolean>("clear_achievement_cache", true).catch(() => {});
			}
			this.cacheIndex.username = username;

			this.globalLoading = true;
			this.game = this.t("fetching");
			this.description = "";
			this.fetching = true;

			if (forceFull)
			{
				this.clearRuntimeCache();
			}

			const allNonSteamAppIds = await this.waitForNonSteamAppIds();
			const allNonSteamSet = new Set(allNonSteamAppIds);
			flog("info", `Starting ${forceFull ? "FULL" : "INTELLIGENT"} scan (${allNonSteamAppIds.length} non-Steam apps)`);

			let settingsDirty = false;
			let indexDirty = false;

			// 1. Prune removed Steam shortcuts (only if Steam returned non-empty list or cache was already empty)
			if (allNonSteamAppIds.length > 0 || Object.keys(this.cacheIndex.apps).length === 0)
			{
				const removedFromOverrides = Object.keys(this.customIdsOverrides)
					.map((k) => Number.parseInt(k, 10))
					.filter((id) => Number.isFinite(id) && !allNonSteamSet.has(id));
				const removedFromIds = Object.keys(this.ids)
					.map((k) => Number.parseInt(k, 10))
					.filter((id) => Number.isFinite(id) && !allNonSteamSet.has(id));
				const removedFromIndex = Object.keys(this.cacheIndex.apps)
					.map((k) => Number.parseInt(k, 10))
					.filter((id) => Number.isFinite(id) && !allNonSteamSet.has(id));

				const allRemoved = new Set([...removedFromOverrides, ...removedFromIds, ...removedFromIndex]);
				if (allRemoved.size > 0)
				{
					flog("info", `Pruning ${allRemoved.size} removed Steam shortcuts from cache`);
					const orphanedGameIds = new Set<number>();
					for (const appId of allRemoved)
					{
						const prevGameId = this.cacheIndex.apps[appId]?.game_id;
						if (prevGameId)
						{
							orphanedGameIds.add(prevGameId);
						}
						this.clearRuntimeCacheForAppId(appId);
						delete this.ids[appId];
						delete this.customIdsOverrides[appId];
						delete this.cacheIndex.apps[appId];
					}
					const stillUsedGameIds = new Set(
						Object.values(this.cacheIndex.apps).map((a) => a.game_id)
					);
					for (const gid of orphanedGameIds)
					{
						if (!stillUsedGameIds.has(gid))
						{
							void call<[number], boolean>("delete_cached_game", gid).catch(() => {});
						}
					}
					settingsDirty = true;
					indexDirty = true;
				}
			}

			// 2. Partition all non-Steam apps into buckets
			const newAppsToMap: number[] = [];
			const cachedMappedApps: Array<{ appId: number; gameId: number; }> = [];
			const uncachedMappedApps: Array<{ appId: number; gameId: number; }> = [];

			for (const appId of allNonSteamAppIds)
			{
				const mappedGameId = this.getMappedGameId(appId);
				if (typeof mappedGameId === "number" && mappedGameId > 0)
				{
					const summary = this.cacheIndex.apps[appId];
					if (!forceFull && summary && summary.game_id === mappedGameId)
					{
						cachedMappedApps.push({ appId, gameId: mappedGameId });
					} else
					{
						uncachedMappedApps.push({ appId, gameId: mappedGameId });
					}
				} else if (mappedGameId === undefined)
				{
					newAppsToMap.push(appId);
				} else if (forceFull && this.customIdsOverrides[appId] && this.customIdsOverrides[appId].retro_achivement_game_id === null)
				{
					// On explicit Full Rescan, re-check previously unmatched ROM shortcuts (not desktop apps)
					newAppsToMap.push(appId);
				}
			}

			// 3. Only load hashlibrary & hash ROMs if there are actually new/unmapped apps!
			if (newAppsToMap.length > 0)
			{
				flog("info", `Mapping ${newAppsToMap.length} new/unmapped non-Steam apps`);
				await this.ensureHashLibrary(forceFull);
				this.fetching = false;
				this.total = newAppsToMap.length;
				this.processed = 0;

				await Promise.map(newAppsToMap, async (appId) =>
				{
					const overview = appStore?.GetAppOverviewByAppID?.(appId);
					if (overview?.display_name)
					{
						this.game = overview.display_name;
					}
					const resolved = await this.resolveAppMapping(appId, forceFull);
					if (resolved.dirty)
					{
						settingsDirty = true;
					}
					if (typeof resolved.gameId === "number" && resolved.gameId > 0)
					{
						uncachedMappedApps.push({ appId, gameId: resolved.gameId });
					}
					this.processed++;
				}, { concurrency: 4 });
			}

			// 4. Batched 1-call progress diff for already-cached mapped apps!
			const changedApps: Array<{ appId: number; gameId: number; }> = [];
			let unchangedCount = 0;

			if (!forceFull && cachedMappedApps.length > 0)
			{
				this.fetching = true;
				this.game = this.t("fetching");
				const gameIdsToCheck = cachedMappedApps.map((item) => item.gameId);
				const batchCount = Math.ceil(new Set(gameIdsToCheck).size / USER_PROGRESS_BATCH_SIZE);
				const diffStart = Date.now();
				const remoteProgressMap = await this.fetchUserProgressBatch(gameIdsToCheck);

				if (remoteProgressMap !== null)
				{
					flog("info", `API_GetUserProgress batch check completed (${batchCount} call(s) for ${cachedMappedApps.length} cached apps in ${Date.now() - diffStart}ms)`);
					for (const item of cachedMappedApps)
					{
						const cachedSummary = this.cacheIndex.apps[item.appId];
						const remoteSig = remoteProgressMap[item.gameId];
						if (!remoteSig)
						{
							flog("warn", `No progress returned for game ${item.gameId} (app ${item.appId}); keeping cached data`);
							unchangedCount++;
							continue;
						}
						if (progressSignaturesEqual(cachedSummary?.progress, remoteSig))
						{
							unchangedCount++;
						} else
						{
							flog(
								"info",
								`Detected change for app ${item.appId} (game ${item.gameId}, "${cachedSummary?.title || ""}"): ` +
								`cached [${formatProgressSignature(cachedSummary.progress)}] -> remote [${formatProgressSignature(remoteSig)}]`
							);
							changedApps.push(item);
						}
					}
				} else
				{
					flog("warn", "API_GetUserProgress batch check failed; preserving existing persistent cache");
					unchangedCount = cachedMappedApps.length;
				}
			}

			const appsToFetch = [...uncachedMappedApps, ...changedApps];
			flog(
				"info",
				`Scan plan: cachedUnchanged=${unchangedCount}, changed=${changedApps.length}, newOrUncached=${uncachedMappedApps.length}, totalToFetch=${appsToFetch.length}`
			);

			// 5. Fetch ONLY new or changed games from RA API
			if (appsToFetch.length > 0)
			{
				this.fetching = false;
				this.total = appsToFetch.length;
				this.processed = 0;

				const fetchedAppIds: number[] = [];

				await Promise.map(appsToFetch, async ({ appId, gameId }) =>
				{
					const overview = appStore?.GetAppOverviewByAppID?.(appId);
					const hash = this.getMappedHash(appId);
					try
					{
						const retro = await this.fetchGameFromRA(appId, gameId, hash);
						if (retro && retro.game?.achievements)
						{
							const processed = this.processRetroAchievements(retro);
							this.commitFetchedToMemory(appId, processed);
							const count = Object.keys(retro.game.achievements).length;
							this.game = overview?.display_name || retro.game.title || String(appId);
							this.description = format(this.t("foundAchievements"), count, retro.md5);
							fetchedAppIds.push(appId);
						} else
						{
							this.game = overview?.display_name || String(appId);
							this.description = this.t("noAchievements");
						}
						indexDirty = true;
					} catch (e: any)
					{
						flog("error", `Error fetching game ${gameId} (app ${appId}): ${e?.message ?? String(e)}`);
					} finally
					{
						this.processed++;
					}
				}, { concurrency: 4 });

				if (fetchedAppIds.length > 0)
				{
					await this.syncSteamProgressCache(fetchedAppIds);
				}
			}

			// 6. Single batched persistence flush at the end
			if (settingsDirty)
			{
				await this.saveCache();
			}
			this.cacheIndex.last_sync_at = Date.now();
			if (indexDirty || appsToFetch.length > 0 || !forceFull)
			{
				await this.saveAchievementIndex();
			}

			this.globalLoading = false;
			this.fetching = false;
			this.game = this.t("fetching");
			this.description = "";
			this.processed = 0;
			this.total = 0;
			this._state.notifyUpdate();

			flog("info", `Finished ${forceFull ? "FULL" : "INTELLIGENT"} scan in ${Date.now() - startTime}ms (fetched=${appsToFetch.length}, skippedUnchanged=${unchangedCount})`);
		} catch (e: any)
		{
			this.globalLoading = false;
			this.fetching = false;
			this.errored = true;
			this.description = `${e.constructor.name}: ${e.message}`;

			this.logger.error(e, `${e.constructor.name}: ${e.message}`);
			flog("error", `Scan failed: ${e?.constructor?.name ?? "Error"}: ${e?.message ?? String(e)}`);
		}
	}

	async refresh(): Promise<void>
	{
		await this.refreshAchievements({ forceFull: false });
	}

	async fullRescan(): Promise<void>
	{
		await this.refreshAchievements({ forceFull: true });
	}

	private scheduleSyncWhenOnline(): void
	{
		if (this.onlineWaitActive || this.disposed)
		{
			return;
		}
		this.onlineWaitActive = true;
		void (async () =>
		{
			try
			{
				while (!this.disposed)
				{
					await sleep(5000);
					if (this.disposed)
					{
						return;
					}
					if (await checkOnlineStatus())
					{
						flog("info", "Connectivity restored; running Intelligent Scan");
						await this.refresh();
						return;
					}
				}
			} finally
			{
				this.onlineWaitActive = false;
			}
		})();
	}

	async init(): Promise<void>
	{
		this.disposed = false;
		const bootStart = Date.now();

		// Phase 1: Instant offline hydration from persistent disk cache
		await this.loadCache();
		await this.loadAchievementIndex();
		await this.syncSteamProgressCache();
		this._state.notifyUpdate();
		flog("info", `Phase 1 offline hydration complete in ${Date.now() - bootStart}ms (${Object.keys(this.cacheIndex.apps).length} cached apps)`);

		// Phase 2: Background differential sync once online
		if (await checkOnlineStatus())
		{
			await this.refresh();
		} else
		{
			flog("info", "Offline at startup; serving cached achievements until connectivity returns");
			this.scheduleSyncWhenOnline();
		}
	}

	async deinit(): Promise<void>
	{
		this.disposed = true;
	}

	isReady(steamAppId: number): boolean
	{
		if (!!this.userAchievements[steamAppId]?.data && !this.userAchievements[steamAppId].loading)
		{
			return true;
		}
		const summary = this.cacheIndex.apps[steamAppId];
		return Boolean(summary && summary.total > 0);
	}
}
