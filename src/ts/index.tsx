import
{
	afterPatch,
	beforePatch,
	callOriginal,
	findModuleExport,
	modules,
	Patch,
	replacePatch,
	Router,
	staticClasses
} from "@decky/ui";
import { call, definePlugin, routerHook } from "@decky/api";
import { FaClipboardCheck } from "react-icons/fa";
import { SettingsComponent } from "./components/settingsComponent";
import { EmuchievementsComponent } from "./components/emuchievementsComponent";
import { EmuchievementsState, EmuchievementsStateContextProvider } from "./hooks/achievementsContext";
import Logger from "./logger";
import
{
	AppDetailsStore, AppStore,
	CollectionStore,
	SteamAppAchievement,
	SteamAppOverview
} from "./SteamTypes";
import { EventBus, MountManager } from "./System";
import { patchAppPage } from "./RoutePatches";
import { getTranslateFunc } from "./useTranslations";
import { GameListComponent } from "./components/gameListComponent";
import { FetchedAchievements, StoreCategory } from "./AchievementsManager";
import { retroGameToSteamQueryData } from "./Mappers";
declare global
{
	// @ts-ignore
	let SteamClient: SteamClient;
	let appStore: AppStore;
	// @ts-ignore
	let appDetailsStore: AppDetailsStore;

	let appDetailsCache: any;
	// let appDetailsCache: {
	// 	SetCachedDataForApp(appid: number, field: string, number: number, data: any): void;
	// };

	let appAchievementProgressCache: {
		m_achievementProgress: {
			nVersion: number,
			mapCache: Map<number, {
				all_unlocked: boolean,
				appid: number,
				cache_time: number,
				percentage: number,
				total: number,
				unlocked: number;
			}>;
		};
		RequestCacheUpdate(): Promise<void>;
		LoadCacheFile(): Promise<void>;
		SaveCacheFile(): Promise<void>;
	};

	let collectionStore: CollectionStore;
}

function safeFindModuleExport(filter: (moduleExport: any) => boolean)
{
	try
	{
		return findModuleExport(filter);
	} catch (_)
	{
		return undefined;
	}
}

const AppDetailsSections = safeFindModuleExport((m) =>
	typeof m === 'function' &&
	typeof m.prototype?.GetSections === 'function' &&
	m.toString().includes("m_setSectionsMemo")
) ?? safeFindModuleExport((m) =>
	typeof m === 'function' &&
	typeof m.prototype?.GetSections === 'function'
);

const Achievements = safeFindModuleExport((m) =>
	Boolean(m && typeof m === 'object' && m.m_mapMyAchievements)
);

interface QueryClientLike
{
	setQueryData(queryKey: unknown[], data: unknown, options?: { updatedAt?: number; }): unknown;
	getQueryCache(): {
		subscribe(callback: (event: any) => void): () => void;
	};
	invalidateQueries(filters?: unknown): Promise<void>;
	cancelQueries?(filters?: unknown): Promise<void>;
}

function findQueryClients(): QueryClientLike[]
{
	const clients: QueryClientLike[] = [];
	const seen = new Set<unknown>();
	for (const m of modules.values())
	{
		for (const mod of [m?.default, m])
		{
			if (!mod || typeof mod !== "object" || mod === window) continue;
			for (const prop in mod)
			{
				try
				{
					const val = mod[prop];
					if (
						val &&
						typeof val === "object" &&
						!seen.has(val) &&
						typeof val.setQueryData === "function" &&
						typeof val.getQueryCache === "function" &&
						typeof val.invalidateQueries === "function"
					)
					{
						seen.add(val);
						clients.push(val as QueryClientLike);
					}
				} catch (_) {}
			}
		}
	}
	return clients;
}

const flog = (level: "info" | "warn" | "error", message: string) =>
	call<[string, string], void>("log_frontend", level, message).catch(() => {});

const QUERY_CACHE_FRESH_OFFSET_MS = 30 * 24 * 60 * 60 * 1000;

interface Hook
{
	unregister(): void;
}

export default definePlugin(function ()
{
	const t = getTranslateFunc();
	const logger = new Logger("Index");
	const state = new EmuchievementsState();
	let lifetimeHook: Hook;

	const eventBus = new EventBus();
	const mountManager = new MountManager(eventBus, logger);

	let queryClients: QueryClientLike[] = [];
	let queryCacheUnsubscribers: Array<() => void> = [];
	const syncingQueryApps = new Set<number>();
	const pendingQuerySyncApps = new Set<number>();
	const runningAppDetailsHandles = new Map<number, Hook>();
	const sectionsMemo = new WeakMap<object, { source: Set<string>; result: Set<string>; gamePage: boolean; }>();
	const patchedAppDetailsSectionsProtos = new WeakSet<object>();
	const lazyAppDetailsSectionsPatches: Patch[] = [];
	let lastKnownSteamId = "";

	function patchSectionsSet(cacheKey: object | undefined, source: Set<string>, overview: SteamAppOverview | undefined): Set<string>
	{
		if (overview?.app_type !== 1073741824 || !(source instanceof Set))
		{
			return source;
		}
		const wantAchievements = Boolean(state.settings.general.game_page);
		if (source.has("achievements") === wantAchievements)
		{
			return source;
		}
		const memo = cacheKey && typeof cacheKey === "object" ? sectionsMemo.get(cacheKey) : undefined;
		if (memo && memo.source === source && memo.gamePage === wantAchievements)
		{
			return memo.result;
		}
		const next = new Set(source);
		if (wantAchievements)
		{
			next.add("achievements");
		} else
		{
			next.delete("achievements");
		}
		if (cacheKey && typeof cacheKey === "object")
		{
			sectionsMemo.set(cacheKey, { source, result: next, gamePage: wantAchievements });
		}
		return next;
	}

	function ensureAppDetailsSectionsPatched(proto: any, sourceLabel: string): Patch | undefined
	{
		if (!proto || typeof proto !== "object" || typeof proto.GetSections !== "function" || patchedAppDetailsSectionsProtos.has(proto))
		{
			return undefined;
		}
		patchedAppDetailsSectionsProtos.add(proto);
		const patch = afterPatch(proto, "GetSections", function(this: any, args: any[], ret: Set<string>)
		{
			const overview: SteamAppOverview | undefined = args?.[0] ?? this?.props?.overview;
			return patchSectionsSet(this && typeof this === "object" ? this : overview, ret, overview);
		});
		if (sourceLabel !== "module")
		{
			lazyAppDetailsSectionsPatches.push(patch);
			flog("info", `Lazily patched AppDetailsSections.prototype.GetSections (${sourceLabel})`);
		}
		return patch;
	}

	function getQueryClients(): QueryClientLike[]
	{
		if (queryClients.length === 0)
		{
			queryClients = findQueryClients();
		}
		return queryClients;
	}

	function getCurrentSteamId(appid?: number): string
	{
		const candidates = [
			() => Achievements?.m_CMInterface?.steamid?.ConvertTo64BitString?.(),
			() => (appDetailsStore as any)?.CMInterface?.()?.steamid?.ConvertTo64BitString?.(),
			() => (window as any)?.App?.m_CurrentUser?.strSteamID,
			() => (appid ? appDetailsStore?.GetAppDetails?.(appid)?.strOwnerSteamID : undefined),
		];
		for (const get of candidates)
		{
			try
			{
				const value = get();
				if (typeof value === "string" && value.length > 0 && value !== "0")
				{
					lastKnownSteamId = value;
					return value;
				}
			} catch (_) {}
		}
		return lastKnownSteamId;
	}

	function syncAchievementsToSteam(appid: number, fetched?: FetchedAchievements, overrideSteamId?: string)
	{
		const data = fetched ?? state.managers.achievementManager.getCachedAchievements(appid);
		if (!data?.retro || !data.user?.data || !data.global?.data)
		{
			return;
		}

		if (overrideSteamId && overrideSteamId !== "0")
		{
			lastKnownSteamId = overrideSteamId;
		}

		// 1. Sync to Steam's React Query cache (drives Game Mode "Your Stuff", PlayBar, and new Achievements page)
		const steamId = overrideSteamId && overrideSteamId !== "0" ? overrideSteamId : getCurrentSteamId(appid);
		const clients = getQueryClients();
		if (clients.length > 0)
		{
			const bundle = retroGameToSteamQueryData(
				appid,
				steamId || "0",
				data.retro.game
			);
			const updatedAt = Date.now() + QUERY_CACHE_FRESH_OFFSET_MS;

			syncingQueryApps.add(appid);
			try
			{
				for (const client of clients)
				{
					try
					{
						client.setQueryData(["achievements", appid, "schema_v2"], bundle.schema, { updatedAt });
						client.setQueryData(["achievements", appid, "schema"], bundle.schema, { updatedAt });
						client.setQueryData(["achievements", appid, "globalpercentages"], bundle.globalPercentages, { updatedAt });
						if (steamId)
						{
							client.setQueryData(["achievements", appid, "user_achievements", steamId], bundle.userAchievements, { updatedAt });
							client.setQueryData(["achievements", appid, "local_user_achievements", steamId], null, { updatedAt });
						}
					} catch (e)
					{
						logger.error("Failed updating Steam QueryClient achievements cache", e);
					}
				}
			} finally
			{
				syncingQueryApps.delete(appid);
			}
		}

		// 2. Sync to legacy MobX Achievements store
		if (Achievements?.m_mapMyAchievements && Achievements?.m_mapGlobalAchievements)
		{
			try
			{
				Achievements.m_mapMyAchievements.set(appid, data.user);
				Achievements.m_mapGlobalAchievements.set(appid, data.global);
			} catch (e)
			{
				logger.error("Failed updating legacy Achievements store", e);
			}
		}

		// 3. Sync to legacy appDetailsStore
		setAchievements(appid, data);
	}

	state.managers.achievementManager.onAchievementsUpdated = (appId: number, fetched: FetchedAchievements) =>
	{
		syncAchievementsToSteam(appId, fetched);
	};

	logger.debug(Achievements);

	mountManager.addPageMount("/emuchievements/settings", () =>
		<EmuchievementsStateContextProvider emuchievementsState={state}>
			<SettingsComponent />
		</EmuchievementsStateContextProvider>
	);

	mountManager.addPageMount("/emuchievements/achievements", () =>
		<EmuchievementsStateContextProvider emuchievementsState={state}>
			<GameListComponent />
		</EmuchievementsStateContextProvider>
	);

	mountManager.addMount({
		mount: function (): void
		{
			const clients = getQueryClients();
			const hasUrlStore = typeof (window as any)?.urlStore?.BuildCachedAchievementIconURL === "function";
			const hasRemotePlayStore = typeof (window as any)?.RemotePlayStore_SteamUI?.BIsStreamingRemotePlayTogetherGame === "function";
			flog(
				"info",
				`Mounted Steam hooks: queryClients=${clients.length}, AppDetailsSections=${!!AppDetailsSections}, Achievements=${!!Achievements}, urlStore=${hasUrlStore}, remotePlayStore=${hasRemotePlayStore}, steamId=${!!getCurrentSteamId()}`
			);
			queryCacheUnsubscribers = clients.map(client =>
			{
				try
				{
					return client.getQueryCache().subscribe((event: any) =>
					{
						const key = event?.query?.queryKey;
						if (!Array.isArray(key) || key[0] !== "achievements" || typeof key[1] !== "number")
						{
							return;
						}
						const appid: number = key[1];
						const subKey = key[2];
						if (
							subKey !== "schema_v2" &&
							subKey !== "schema" &&
							subKey !== "globalpercentages" &&
							subKey !== "user_achievements" &&
							subKey !== "local_user_achievements"
						)
						{
							return;
						}
						if (syncingQueryApps.has(appid))
						{
							return;
						}
						if (appStore?.GetAppOverviewByAppID?.(appid)?.app_type !== 1073741824)
						{
							return;
						}

						const isUserSubKey = subKey === "user_achievements" || subKey === "local_user_achievements";
						const querySteamId = isUserSubKey && typeof key[3] === "string" && key[3] !== "" && key[3] !== "0"
							? key[3]
							: undefined;
						if (isUserSubKey && !querySteamId)
						{
							return;
						}
						if (querySteamId)
						{
							lastKnownSteamId = querySteamId;
						}

						const queryState = event?.query?.state;
						const qData = queryState?.data;
						const needsData =
							subKey === "local_user_achievements"
								? (queryState?.status === "error" || (qData === undefined && queryState?.status === "pending"))
								: (
									queryState?.status === "error" ||
									qData == null ||
									((subKey === "schema_v2" || subKey === "schema") && !(qData?.groups?.length > 0)) ||
									(subKey === "globalpercentages" && (!qData?.percentages || Object.keys(qData.percentages).length === 0)) ||
									(subKey === "user_achievements" && !qData?.groups?.[0]?.is_achievable)
								);

						if (!needsData || pendingQuerySyncApps.has(appid))
						{
							return;
						}

						pendingQuerySyncApps.add(appid);
						queueMicrotask(() =>
						{
							pendingQuerySyncApps.delete(appid);
							const cached = state.managers.achievementManager.getCachedAchievements(appid);
							if (cached)
							{
								syncAchievementsToSteam(appid, cached, querySteamId);
							} else
							{
								state.managers.achievementManager.fetchAchievements(appid);
							}
						});
					});
				} catch (e)
				{
					logger.error("Failed subscribing to Steam QueryCache", e);
					return () => {};
				}
			});
		},
		unMount: function (): void
		{
			queryCacheUnsubscribers.forEach(unsub =>
			{
				try { unsub(); } catch (_) {}
			});
			queryCacheUnsubscribers = [];
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			if (!Achievements?.__proto__)
			{
				return { unpatch() {} } as Patch;
			}
			return replacePatch(
				Achievements.__proto__,
				"LoadMyAchievements",
				args =>
				{
					const appid = args[0];
					if (appStore?.GetAppOverviewByAppID?.(appid)?.app_type === 1073741824)
					{
						const data = state.managers.achievementManager.fetchAchievements(appid);
						if (!data.user.loading && data.user.data)
						{
							Achievements.m_mapGlobalAchievements.set(appid, data.global);
							Achievements.m_mapMyAchievements.set(appid, data.user);
						}
						return;
					}
					return callOriginal;
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			return replacePatch(
				// @ts-ignore
				appStore.allApps[0].__proto__,
				"BHasStoreCategory",
				function (args)
				{
					// @ts-ignore
					if ((this as SteamAppOverview).app_type == 1073741824)
					{
						// @ts-ignore
						if (state.settings.general.store_category && state.managers.achievementManager.isReady((this as SteamAppOverview).appid) && args[0] === StoreCategory.Achievements)
						{
							return true;
						}
					}
					return callOriginal;
				}
			);
		}
	});

	function buildSteamAppAchievements(achievements: FetchedAchievements)
	{
		if (!achievements.user?.data)
		{
			return undefined;
		}
		const nAchieved = Object.keys(achievements.user.data.achieved).length;
		const nTotal = nAchieved + Object.keys(achievements.user.data.unachieved).length;
		if (nTotal === 0)
		{
			return undefined;
		}
		const vecHighlight: SteamAppAchievement[] = Object.values(achievements.user.data.achieved);
		const vecUnachieved: SteamAppAchievement[] = Object.values(achievements.user.data.unachieved);
		return {
			nAchieved,
			nTotal,
			vecAchievedHidden: [],
			vecHighlight,
			vecUnachieved
		};
	}

	function setAchievements(appid: number, fetched?: FetchedAchievements)
	{
		let appData = appDetailsStore?.GetAppData?.(appid);
		if (appData?.details?.achievements && !appData.bLoadingAchievments && (fetched || appData.details.achievements.nTotal === 0))
		{
			appData.bLoadingAchievments = true;
			try
			{
				const achievements = fetched ?? state.managers.achievementManager.fetchAchievements(appid);
				const steamAchievements = buildSteamAppAchievements(achievements);
				if (steamAchievements)
				{
					const existing = appData.details.achievements;
					if (
						existing.nTotal === steamAchievements.nTotal &&
						existing.nAchieved === steamAchievements.nAchieved &&
						(existing.vecHighlight?.length ?? 0) === steamAchievements.vecHighlight.length &&
						(existing.vecUnachieved?.length ?? 0) === steamAchievements.vecUnachieved.length &&
						existing.vecHighlight?.[0]?.strName === steamAchievements.vecHighlight[0]?.strName &&
						existing.vecUnachieved?.[0]?.strName === steamAchievements.vecUnachieved[0]?.strName
					)
					{
						return;
					}
					appData.details.achievements = steamAchievements;
					logger.debug("achievementsCachedData", steamAchievements);
					try { appDetailsCache?.SetCachedDataForApp?.(appid, "achievements", 2, steamAchievements); } catch (_) {}
				}
			} finally
			{
				appData.bLoadingAchievments = false;
			}
		}
	}

	function untrackRunningAppDetails(appid: number)
	{
		const existing = runningAppDetailsHandles.get(appid);
		if (existing)
		{
			runningAppDetailsHandles.delete(appid);
			try { existing.unregister(); } catch (_) {}
		}
	}

	function trackRunningAppDetails(appid: number)
	{
		if (!appid || typeof appDetailsStore?.RegisterForAppData !== "function")
		{
			return;
		}
		untrackRunningAppDetails(appid);
		try
		{
			// Holding a RegisterForAppData subscription while a non-Steam game runs keeps
			// appData.details warm and invokes our listener synchronously inside Steam's own
			// AppDetailsChanged @action.bound transaction before MobX notifies overlay UI hooks
			// (it()/kt() in sp.js), without patching read-only AppDetailsChanged or GetAppDetails.
			const handle = appDetailsStore.RegisterForAppData(appid, (details) =>
			{
				if (details?.achievements && details.achievements.nTotal === 0)
				{
					const cached = state.managers.achievementManager.getCachedAchievements(appid);
					if (cached)
					{
						setAchievements(appid, cached);
					}
				}
			});
			runningAppDetailsHandles.set(appid, handle);
		} catch (e)
		{
			logger.error("Failed registering running app details hook", e);
		}
	}

	mountManager.addPatchMount({
		patch(): Patch
		{
			return beforePatch(
				appDetailsStore,
				"GetAchievements",
				args =>
				{
					setAchievements(args[0]);
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			const urlStore = (window as any)?.urlStore;
			if (typeof urlStore?.BuildCachedAchievementIconURL !== "function")
			{
				return { unpatch() {} } as Patch;
			}
			return replacePatch(
				urlStore,
				"BuildCachedAchievementIconURL",
				args =>
				{
					const icon = args?.[1];
					if (typeof icon === "string" && /^https?:\/\//i.test(icon))
					{
						return icon;
					}
					return callOriginal;
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			const remotePlayStore = (window as any)?.RemotePlayStore_SteamUI;
			if (typeof remotePlayStore?.BIsStreamingRemotePlayTogetherGame !== "function")
			{
				return { unpatch() {} } as Patch;
			}
			return beforePatch(
				remotePlayStore,
				"BIsStreamingRemotePlayTogetherGame",
				args =>
				{
					const runningAppId = typeof args?.[0] === "number" && args[0] > 0
						? args[0]
						: ((Router.MainRunningApp as SteamAppOverview | undefined)?.appid ?? 0);
					if (runningAppId && state.managers.achievementManager.isReady(runningAppId))
					{
						setAchievements(runningAppId);
					}
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			if (typeof (Router as any)?.BIsStreamingRemotePlayTogetherGame !== "function")
			{
				return { unpatch() {} } as Patch;
			}
			return beforePatch(
				Router,
				"BIsStreamingRemotePlayTogetherGame",
				_ =>
				{
					const runningAppId = (Router.MainRunningApp as SteamAppOverview | undefined)?.appid ?? 0;
					if (runningAppId && state.managers.achievementManager.isReady(runningAppId))
					{
						setAchievements(runningAppId);
					}
				}
			);
		}
	});

	mountManager.addPatchMount({
		patch(): Patch
		{
			return ensureAppDetailsSectionsPatched(AppDetailsSections?.prototype, "module") ?? ({ unpatch() {} } as Patch);
		}
	});

	mountManager.addMount({
		mount: function (): void
		{
			const runningApp = Router?.MainRunningApp as SteamAppOverview | undefined;
			if (runningApp?.appid && runningApp.app_type === 1073741824)
			{
				trackRunningAppDetails(runningApp.appid);
			}

			lifetimeHook = SteamClient.GameSessions.RegisterForAppLifetimeNotifications((update: {
				unAppID: number;
				nInstanceID: number;
				bRunning: boolean;
			}) =>
			{
				logger.debug("lifetime", update);
				if ((appStore.GetAppOverviewByAppID(update.unAppID) as SteamAppOverview | undefined)?.app_type == 1073741824)
				{
					if (update.bRunning)
					{
						trackRunningAppDetails(update.unAppID);
						const cached = state.managers.achievementManager.getCachedAchievements(update.unAppID);
						if (cached)
						{
							syncAchievementsToSteam(update.unAppID, cached);
						} else
						{
							state.managers.achievementManager.fetchAchievements(update.unAppID);
						}
					} else
					{
						untrackRunningAppDetails(update.unAppID);
						void state.managers.achievementManager.refreshSingleApp(update.unAppID);
					}
				}
			});
		},
		unMount: function (): void
		{
			lifetimeHook?.unregister();
			for (const appid of Array.from(runningAppDetailsHandles.keys()))
			{
				untrackRunningAppDetails(appid);
			}
		}
	});

	mountManager.addMount(patchAppPage({
		patchSectionsSet,
		onAppDetailsSectionsDiscovered: (proto) => ensureAppDetailsSectionsPatched(proto, "route"),
		onAppDetailsViewWrapped: () => flog("info", "Wrapped GamepadUI AppDetails view via /library/app/:appid route patch")
	}));

	mountManager.addMount({
		mount(): void {},
		unMount(): void
		{
			while (lazyAppDetailsSectionsPatches.length > 0)
			{
				const p = lazyAppDetailsSectionsPatches.pop();
				try { p?.unpatch(); } catch (_) {}
			}
		}
	});

	mountManager.addMount({
		mount: async function (): Promise<void>
		{
			await state.init();
		},
		unMount: async function (): Promise<void>
		{
			await state.deinit();
		}
	});

	const unregister = mountManager.register();

	//console.log(d);
	return {
		name: t("title"),
		titleView: <div className={staticClasses.Title}>{t("title")}</div>,
		content:
			<EmuchievementsStateContextProvider emuchievementsState={state}>
				<EmuchievementsComponent />
			</EmuchievementsStateContextProvider>,
		icon: <FaClipboardCheck />,
		onDismount()
		{
			routerHook.removeRoute("/emuchievements/settings");
			routerHook.removeRoute("/emuchievements/achievements");
			unregister();
		},
	};
});