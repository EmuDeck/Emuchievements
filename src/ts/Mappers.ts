import { SteamAppAchievement } from "./SteamTypes";
import { GameExtendedAchievementEntityWithUserProgress as Achievement, GameInfoAndUserProgress as Game, GetGameInfoAndUserProgressResponse as GameRaw } from "@retroachievements/api";

function getAchievementTitle(achievement: Achievement): string {
	if (!achievement.title) {
		return "";
	}

	const prefixes: string[] = [];

	if (achievement.dateEarnedHardcore) {
		prefixes.push("[HARDCORE]");
	}

	if (achievement.title.includes("[m]")) {
		prefixes.push("[MISSABLE]");
	}

	const cleanTitle = achievement.title.replace(/\[m\]/g, "").trim();
	const prefixStr = prefixes.length > 0 ? `${prefixes.join("")} ` : "";

	const hasPoints = typeof achievement.points === "number" && Number.isFinite(achievement.points);
	const hasTrueRatio = typeof achievement.trueRatio === "number" && Number.isFinite(achievement.trueRatio);
	let scoreSuffix = "";
	if (hasPoints && hasTrueRatio) {
		scoreSuffix = ` (${achievement.points}) (${achievement.trueRatio})`;
	} else if (hasPoints) {
		scoreSuffix = ` (${achievement.points})`;
	}

	return `${prefixStr}${cleanTitle}${scoreSuffix}`;
}

function getAchievementImage(achievement: Achievement) {
	const { badgeName } = achievement;

	if (achievement.dateEarned || achievement.dateEarnedHardcore) {
		return `https://media.retroachievements.org/Badge/${badgeName ? badgeName : "0"}.png`;
	}

	return `https://media.retroachievements.org/Badge/${badgeName ? badgeName : "0"}_lock.png`;
}

function getAchievementUnlockTime(achievement: Achievement): number {
	const dateStr = achievement.dateEarnedHardcore || achievement.dateEarned;
	if (!dateStr) {
		return 0;
	}
	const date = new Date(dateStr);
	const ts = (date.getTime() / 1000) + (date.getTimezoneOffset() * 60);
	return Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
}

export interface SteamQueryAchievementItem {
	internal_key: number;
	api_name: string;
	name: string;
	description: string;
	hidden: boolean;
	archived: boolean;
	icon_achieved: string;
	icon_unachieved: string;
	groupid: number;
}

export interface SteamQueryAchievementGroup {
	id: number;
	archived: boolean;
	developeronly: boolean;
	ispublic: boolean;
	dlcappid: number;
	order: number;
	achievements: SteamQueryAchievementItem[];
}

export interface SteamQueryAchievementSchema {
	appid: number;
	language: string;
	groups: SteamQueryAchievementGroup[];
	schema_hash: number;
	schema_version: number;
}

export interface SteamQueryGlobalPercentages {
	percentages: Record<number, number>;
}

export interface SteamQueryUserAchievementEntry {
	internal_key: number;
	unlocked: boolean;
	unlock_time: number;
}

export interface SteamQueryUserGroupEntry {
	groupid: number;
	is_achievable: boolean;
	completed_achievements: number;
	is_completed: boolean;
	time_completed?: number;
}

export interface SteamQueryUserAchievements {
	appid: number;
	steamid: string;
	achievements: Record<number, SteamQueryUserAchievementEntry>;
	groups: Record<number, SteamQueryUserGroupEntry>;
	schema_hash: number;
}

export interface SteamQueryAchievementsBundle {
	schema: SteamQueryAchievementSchema;
	globalPercentages: SteamQueryGlobalPercentages;
	userAchievements: SteamQueryUserAchievements;
}

export function retroGameToSteamQueryData(
	appid: number,
	steamid: string,
	game: Game,
	language: string = "english"
): SteamQueryAchievementsBundle {
	const rawAchievements = Object.values(game?.achievements ?? {})
		.sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));

	const players = game?.numDistinctPlayersCasual || 1;
	const schemaAchievements: SteamQueryAchievementItem[] = [];
	const percentages: Record<number, number> = {};
	const userAchievementMap: Record<number, SteamQueryUserAchievementEntry> = {};

	let unlockedCount = 0;
	let latestUnlockTime = 0;

	rawAchievements.forEach((achievement, index) => {
		const internalKey = typeof achievement.id === "number" && Number.isFinite(achievement.id) && achievement.id > 0
			? achievement.id
			: index + 1;
		const badge = achievement.badgeName ? achievement.badgeName : "0";
		const unlocked = Boolean(achievement.dateEarned || achievement.dateEarnedHardcore);
		const unlockTime = getAchievementUnlockTime(achievement);
		const pct = Math.min(100, Math.max(0, ((achievement.numAwarded || 0) / players) * 100.0));

		if (unlocked) {
			unlockedCount++;
			if (unlockTime > latestUnlockTime) {
				latestUnlockTime = unlockTime;
			}
		}

		schemaAchievements.push({
			internal_key: internalKey,
			api_name: String(internalKey),
			name: getAchievementTitle(achievement),
			description: achievement.description || "",
			hidden: false,
			archived: false,
			icon_achieved: `https://media.retroachievements.org/Badge/${badge}.png`,
			icon_unachieved: `https://media.retroachievements.org/Badge/${badge}_lock.png`,
			groupid: 0,
		});

		percentages[internalKey] = pct;

		userAchievementMap[internalKey] = {
			internal_key: internalKey,
			unlocked,
			unlock_time: unlocked ? unlockTime : 0,
		};
	});

	const total = schemaAchievements.length;
	const isCompleted = total > 0 && unlockedCount === total;

	return {
		schema: {
			appid,
			language,
			groups: total > 0 ? [{
				id: 0,
				archived: false,
				developeronly: false,
				ispublic: true,
				dlcappid: 0,
				order: -1,
				achievements: schemaAchievements,
			}] : [],
			schema_hash: 1,
			schema_version: 1,
		},
		globalPercentages: {
			percentages,
		},
		userAchievements: {
			appid,
			steamid,
			achievements: userAchievementMap,
			groups: total > 0 ? {
				0: {
					groupid: 0,
					is_achievable: true,
					completed_achievements: unlockedCount,
					is_completed: isCompleted,
					time_completed: isCompleted && latestUnlockTime > 0 ? latestUnlockTime : undefined,
				},
			} : {},
			schema_hash: 1,
		},
	};
}

export function retroAchievementToSteamAchievement(achievement: Achievement, game: Game): SteamAppAchievement
{
	const achieved = Boolean(achievement.dateEarned || achievement.dateEarnedHardcore);
	return {
		bAchieved: achieved,
		bHidden: false,
		flAchieved: (((achievement.numAwarded ? achievement.numAwarded : 0) / (game.numDistinctPlayersCasual ? game.numDistinctPlayersCasual : 1)) * 100.0),
		flCurrentProgress: achieved ? 1 : 0,
		flMaxProgress: 1,
		flMinProgress: 0,
		rtUnlocked: achievement.dateEarnedHardcore ? ((new Date(achievement.dateEarnedHardcore).getTime() / 1000) + (new Date(achievement.dateEarnedHardcore).getTimezoneOffset() * 60)) : achievement.dateEarned ? ((new Date(achievement.dateEarned).getTime() / 1000) + (new Date(achievement.dateEarned).getTimezoneOffset() * 60)) : 0,
		strDescription: (achievement.description) ? achievement.description : "",
		strID: (achievement.title) ?
			achievement.title
				.toUpperCase()
				.replace(" ", "")
				.replace("-", "")
				.replace("'", "")
				.replace(":", "")
				.replace("\"", "")
				.replace("?", "")
				.replace(".", "")
			: "",
		strImage: getAchievementImage(achievement),
		strName: getAchievementTitle(achievement),
	};
}

export function rawGameToGame(game: GameRaw): Game
{
	return serializeProperties(game, {
		shouldCastToNumbers: [
			"ID",
			"ConsoleID",
			"NumAwarded",
			"NumAwardedHardcore",
			"Points",
			"TrueRatio",
			"DisplayOrder",
			"NumDistinctPlayersCasual",
			"NumDistinctPlayersHardcore",
			"Released"
		]
	});
}

export function serializeProperties<T>(
	originalData: any,
	options: Partial<{
		shouldCastToNumbers: string[];
		shouldMapToBooleans: string[];
	}> = {}
): T
{
	const { shouldCastToNumbers, shouldMapToBooleans } = options;

	let returnValue = originalData;

	if (Array.isArray(originalData))
	{
		const cleanedArray: any[] = [];

		for (const entity of originalData)
		{
			cleanedArray.push(serializeProperties(entity, options));
		}

		returnValue = cleanedArray;
	} else if (!Array.isArray(originalData) && originalData instanceof Object)
	{
		let cleanedObject: Record<string, any> = {};

		for (const [originalKey, originalValue] of Object.entries(originalData))
		{
			let sanitizedValue = originalValue;
			if (shouldCastToNumbers?.includes(originalKey))
			{
				sanitizedValue = originalValue === null ? null : Number(originalValue);
			}

			if (shouldMapToBooleans?.includes(originalKey))
			{
				if (originalValue === null)
				{
					sanitizedValue = null;
				} else
				{
					sanitizedValue = String(originalValue) === "1" ? true : false;
				}
			}

			cleanedObject = {
				...cleanedObject,
				[naiveCamelCase(originalKey)]: serializeProperties(
					sanitizedValue,
					options
				)
			};
		}

		returnValue = cleanedObject;
	}

	return returnValue;
};

const naiveCamelCase = (originalValue: string) =>
{
	// "ID" --> "id", "URL" --> "url"
	if (originalValue.toUpperCase() === originalValue)
	{
		return originalValue.toLowerCase();
	}

	// "GameID" -> "gameID"
	let camelCased =
		originalValue.charAt(0).toLowerCase() + originalValue.slice(1);

	// "gameID" -> "gameId"
	camelCased = camelCased.replaceAll("ID", "Id");

	// "badgeURL" --> "badgeUrl"
	camelCased = camelCased.replaceAll("URL", "Url");

	// "rAPoints" -> "raPoints"
	camelCased = camelCased.replaceAll("rA", "ra");

	// "visibleUserawards" -> "visibleUserAwards"
	camelCased = camelCased.replaceAll("visibleUserawards", "visibleUserAwards");

	return camelCased;
};