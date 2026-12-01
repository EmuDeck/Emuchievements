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
import { Component, ReactNode } from "react";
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
import { checkOnlineStatus, waitForOnline } from "./steam-utils";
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

function safeFindModuleExport<T>(filter: (m: any) => boolean): T | undefined
{
	try
	{
		return findModuleExport(filter) as T | undefined;
	} catch (e)
	{
		console.error("[Emuchievements] findModuleExport scan failed, Steam's webpack internals may have changed", e);
		return undefined;
	}
}

const AppDetailsSections = safeFindModuleExport<any>((m) =>
{
	try
	{
		return typeof m === 'function' &&
			typeof m.prototype?.GetSections === 'function' &&
			m.toString().includes("m_setSectionsMemo");
	} catch (_) { return false; }
}) ?? safeFindModuleExport<any>((m) =>
{
	try
	{
		return typeof m === 'function' && typeof m.prototype?.GetSections === 'function';
	} catch (_) { return false; }
});

const Achievements = safeFindModuleExport<any>(module =>
{
	try
	{
		return typeof module === 'object' && !!module?.m_mapMyAchievements;
	} catch (_) { return false; }
});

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

class PageErrorBoundary extends Component<{ name: string; children?: ReactNode }, { error?: Error }>
{
	state: { error?: Error } = {};

	static getDerivedStateFromError(error: Error)
	{
		return { error };
	}

	componentDidCatch(error: Error)
	{
		flog("error", `${this.props.name} page crashed: ${error?.message}\n${error?.stack ?? ""}`);
	}

	render()
	{
		const { error } = this.state;
		if (!error)
		{
			return this.props.children;
		}
		return (
			<div style={{ marginTop: "40px", padding: "16px", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: "12px" }}>
				{`Emuchievements ${this.props.name} crashed:\n${error.message}\n\n${(error.stack ?? "").slice(0, 700)}`}
			</div>
		);
	}
}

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
	let lastKnownSteamId = "";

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
				data.retro.game,
				state.settings.general.show_achieved_state_prefixes
			);
			const updatedAt = Date.now() + QUERY_CACHE_FRESH_OFFSET_MS;

			syncingQueryApps.add(appid);
			try
			{
				for (const client of clients)
				{
					try
					{
						client.setQueryData(["achievements", appid, "schema"], bundle.schema, { updatedAt });
						client.setQueryData(["achievements", appid, "globalpercentages"], bundle.globalPercentages, { updatedAt });
						if (steamId)
						{
							client.setQueryData(["achievements", appid, "user_achievements", steamId], bundle.userAchievements, { updatedAt });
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
		<PageErrorBoundary name="Settings">
			<EmuchievementsStateContextProvider emuchievementsState={state}>
				<SettingsComponent />
			</EmuchievementsStateContextProvider>
		</PageErrorBoundary>
	);

	mountManager.addPageMount("/emuchievements/achievements", () =>
		<PageErrorBoundary name="Achievements">
			<EmuchievementsStateContextProvider emuchievementsState={state}>
				<GameListComponent />
			</EmuchievementsStateContextProvider>
		</PageErrorBoundary>
	);

	mountManager.addMount({
		mount: function (): void
		{
			const clients = getQueryClients();
			flog(
				"info",
				`Mounted Steam hooks: queryClients=${clients.length}, AppDetailsSections=${!!AppDetailsSections}, Achievements=${!!Achievements}, steamId=${!!getCurrentSteamId()}`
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
						if (subKey !== "schema" && subKey !== "globalpercentages" && subKey !== "user_achievements")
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

						const querySteamId = subKey === "user_achievements" && typeof key[3] === "string" && key[3] !== "" && key[3] !== "0"
							? key[3]
							: undefined;
						if (subKey === "user_achievements" && !querySteamId)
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
							queryState?.status === "error" ||
							qData == null ||
							(subKey === "schema" && !(qData?.groups?.length > 0)) ||
							(subKey === "globalpercentages" && (!qData?.percentages || Object.keys(qData.percentages).length === 0)) ||
							(subKey === "user_achievements" && !qData?.groups?.[0]?.is_achievable);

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
						(existing.vecUnachieved?.length ?? 0) === steamAchievements.vecUnachieved.length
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
			if (!AppDetailsSections?.prototype)
			{
				return { unpatch() {} } as Patch;
			}
			return afterPatch(AppDetailsSections.prototype, 'GetSections', function(this: any, args: any[], ret: Set<string>)
			{
				const overview: SteamAppOverview = args?.[0] ?? this?.props?.overview;
				if (overview?.app_type === 1073741824 && ret instanceof Set)
				{
					const wantAchievements = Boolean(state.settings.general.game_page);
					const memo = this && typeof this === "object" ? sectionsMemo.get(this) : undefined;
					if (memo && memo.source === ret && memo.gamePage === wantAchievements)
					{
						return memo.result;
					}
					const next = new Set(ret);
					if (wantAchievements)
					{
						next.add("achievements");
					} else
					{
						next.delete("achievements");
					}
					if (this && typeof this === "object")
					{
						sectionsMemo.set(this, { source: ret, result: next, gamePage: wantAchievements });
					}
					return next;
				}
				return ret;
			});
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
						state.managers.achievementManager.clearRuntimeCacheForAppId(update.unAppID);
						state.managers.achievementManager.fetchAchievements(update.unAppID);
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

	mountManager.addMount(patchAppPage(state));

	mountManager.addMount({
		mount: async function (): Promise<void>
		{
			if (await checkOnlineStatus())
			{
				await state.init();
			} else
			{
				await waitForOnline();
				await state.init();
			}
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
			unregister();
		},
	};
});