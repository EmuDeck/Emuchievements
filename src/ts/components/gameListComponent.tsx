import { DialogButton, Focusable, Navigation, ProgressBar } from "@decky/ui";
import { memo, useMemo, useState, VFC } from "react";
import { FaChevronDown, FaChevronRight, FaGamepad } from "react-icons/fa";
import { useEmuchievementsState } from "../hooks/achievementsContext";
import { GameProgressSummary } from "../AchievementsManager";
import { format, useTranslations } from "../useTranslations";

const RA_MEDIA_BASE = "https://media.retroachievements.org";

interface SystemGroup
{
	systemName: string;
	games: GameProgressSummary[];
	achieved: number;
	total: number;
	percentage: number;
	scoreAchieved: number;
	possibleScore: number;
}

function getGameIconUrl(imageIcon: string): string | undefined
{
	if (!imageIcon)
	{
		return undefined;
	}
	if (imageIcon.startsWith("http://") || imageIcon.startsWith("https://"))
	{
		return imageIcon;
	}
	const path = imageIcon.startsWith("/") ? imageIcon : `/${imageIcon}`;
	return `${RA_MEDIA_BASE}${path}`;
}

interface GameRowProps
{
	game: GameProgressSummary;
	pointsLabel: string;
}

const GameRow = memo(({ game, pointsLabel }: GameRowProps) =>
{
	const [imgFailed, setImgFailed] = useState(false);
	const iconUrl = useMemo(() => getGameIconUrl(game.imageIcon), [game.imageIcon]);
	const roundedPct = Math.round(game.percentage);

	return (
		<Focusable
			className="emuchievements-game-row"
			focusClassName="emuchievements-row-focused"
			onActivate={() =>
			{
				Navigation.Navigate(`/library/app/${game.appId}/achievements/my/individual`);
				Navigation.CloseSideMenus();
			}}
			style={{
				display: "flex",
				flexDirection: "row",
				alignItems: "center",
				gap: "12px",
				padding: "10px 14px",
				borderRadius: "6px",
				background: "rgba(255, 255, 255, 0.05)",
				border: "1px solid rgba(255, 255, 255, 0.06)",
				cursor: "pointer",
				boxSizing: "border-box",
				width: "100%",
			}}
		>
			{iconUrl && !imgFailed ? (
				<img
					src={iconUrl}
					alt=""
					loading="lazy"
					onError={() => setImgFailed(true)}
					style={{
						width: "44px",
						height: "44px",
						borderRadius: "4px",
						objectFit: "cover",
						flexShrink: 0,
						background: "rgba(0, 0, 0, 0.3)",
					}}
				/>
			) : (
				<div
					style={{
						width: "44px",
						height: "44px",
						borderRadius: "4px",
						flexShrink: 0,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						background: "rgba(255, 255, 255, 0.08)",
						color: "#8b929a",
						fontSize: "20px",
					}}
				>
					<FaGamepad />
				</div>
			)}

			<div
				style={{
					flex: 1,
					minWidth: 0,
					display: "flex",
					flexDirection: "column",
					gap: "6px",
				}}
			>
				<div
					style={{
						display: "flex",
						flexDirection: "row",
						justifyContent: "space-between",
						alignItems: "baseline",
						gap: "12px",
						minWidth: 0,
					}}
				>
					<span
						style={{
							fontSize: "15px",
							fontWeight: 500,
							color: "#ffffff",
							overflow: "hidden",
							textOverflow: "ellipsis",
							whiteSpace: "nowrap",
							minWidth: 0,
							flex: 1,
						}}
					>
						{game.displayName}
					</span>

					<span
						style={{
							fontSize: "13px",
							color: "#c7d5e0",
							flexShrink: 0,
							whiteSpace: "nowrap",
							fontVariantNumeric: "tabular-nums",
						}}
					>
						{`${game.achieved}/${game.total} (${roundedPct}%)`}
						{game.possibleScore > 0
							? ` · ${game.scoreAchieved.toLocaleString()}/${game.possibleScore.toLocaleString()} ${pointsLabel}`
							: ""}
					</span>
				</div>

				<ProgressBar nProgress={game.percentage} />
			</div>
		</Focusable>
	);
});

export const GameListComponent: VFC = () =>
{
	const t = useTranslations();
	const {
		managers: { achievementManager },
		revision,
		expandedSystems,
		toggleSystemExpanded,
		setAllSystemsExpanded,
	} = useEmuchievementsState();

	const unknownSystemLabel = t("unknownSystem");
	const pointsLabel = t("pointsShort");

	const { groups, totalGames, totalAchieved, totalPossible, totalScoreAchieved, totalPossibleScore } = useMemo(() =>
	{
		const allGames = achievementManager.getGamesWithAchievements();
		const bySystem = new Map<string, GameProgressSummary[]>();

		let achievedSum = 0;
		let totalSum = 0;
		let scoreAchievedSum = 0;
		let possibleScoreSum = 0;

		for (const game of allGames)
		{
			const sysName = game.consoleName?.trim() || unknownSystemLabel;
			const bucket = bySystem.get(sysName);
			if (bucket)
			{
				bucket.push(game);
			} else
			{
				bySystem.set(sysName, [game]);
			}
			achievedSum += game.achieved;
			totalSum += game.total;
			scoreAchievedSum += game.scoreAchieved;
			possibleScoreSum += game.possibleScore;
		}

		const sortedGroups: SystemGroup[] = Array.from(bySystem.entries())
			.sort(([a], [b]) =>
			{
				if (a === unknownSystemLabel && b !== unknownSystemLabel) return 1;
				if (b === unknownSystemLabel && a !== unknownSystemLabel) return -1;
				return a.localeCompare(b, undefined, { sensitivity: "base" });
			})
			.map(([systemName, games]) =>
			{
				let sysAchieved = 0;
				let sysTotal = 0;
				let sysScoreAchieved = 0;
				let sysPossibleScore = 0;
				for (const g of games)
				{
					sysAchieved += g.achieved;
					sysTotal += g.total;
					sysScoreAchieved += g.scoreAchieved;
					sysPossibleScore += g.possibleScore;
				}
				return {
					systemName,
					games,
					achieved: sysAchieved,
					total: sysTotal,
					percentage: sysTotal > 0 ? (sysAchieved / sysTotal) * 100 : 0,
					scoreAchieved: sysScoreAchieved,
					possibleScore: sysPossibleScore,
				};
			});

		return {
			groups: sortedGroups,
			totalGames: allGames.length,
			totalAchieved: achievedSum,
			totalPossible: totalSum,
			totalScoreAchieved: scoreAchievedSum,
			totalPossibleScore: possibleScoreSum,
		};
	}, [achievementManager, revision, unknownSystemLabel]);

	const allSystemNames = useMemo(() => groups.map((g) => g.systemName), [groups]);
	const allExpanded = allSystemNames.length > 0 && allSystemNames.every((name) => expandedSystems.has(name));
	const overallPct = totalPossible > 0 ? Math.round((totalAchieved / totalPossible) * 100) : 0;

	const formatGameCount = (count: number) =>
		count === 1 ? t("gameCountSingular") : format(t("gamesCount"), count);

	return (
		<div
			style={{
				marginTop: "40px",
				height: "calc(100% - 40px)",
				overflowY: "auto",
				overflowX: "hidden",
				padding: "16px 28px 64px 28px",
				boxSizing: "border-box",
			}}
		>
			<style>{`
				.emuchievements-row-focused {
					background: rgba(255, 255, 255, 0.16) !important;
					border-color: rgba(255, 255, 255, 0.45) !important;
				}
				.emuchievements-system-focused {
					background: rgba(255, 255, 255, 0.2) !important;
					border-color: rgba(255, 255, 255, 0.5) !important;
				}
			`}</style>

			<Focusable
				style={{
					display: "flex",
					flexDirection: "column",
					gap: "12px",
					maxWidth: "1100px",
					margin: "0 auto",
				}}
			>
				<Focusable
					flow-children="horizontal"
					style={{
						display: "flex",
						flexDirection: "row",
						justifyContent: "space-between",
						alignItems: "center",
						gap: "16px",
						paddingBottom: "10px",
						borderBottom: "1px solid rgba(255, 255, 255, 0.12)",
					}}
				>
					<div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								gap: "10px",
								fontSize: "22px",
								fontWeight: 700,
								color: "#ffffff",
							}}
						>
							<FaGamepad />
							<span>{t("games")}</span>
						</div>

						{totalGames > 0 && (
							<div
								style={{
									fontSize: "13px",
									color: "#b8bcbf",
									fontVariantNumeric: "tabular-nums",
								}}
							>
								{`${formatGameCount(totalGames)} · ${totalAchieved.toLocaleString()}/${totalPossible.toLocaleString()} (${overallPct}%)`}
								{totalPossibleScore > 0
									? ` · ${totalScoreAchieved.toLocaleString()}/${totalPossibleScore.toLocaleString()} ${pointsLabel}`
									: ""}
							</div>
						)}
					</div>

					{groups.length > 0 && (
						<DialogButton
							onClick={() => setAllSystemsExpanded(allSystemNames, !allExpanded)}
							style={{
								width: "auto",
								minWidth: "140px",
								padding: "8px 16px",
								flexShrink: 0,
							}}
						>
							{allExpanded ? t("collapseAll") : t("expandAll")}
						</DialogButton>
					)}
				</Focusable>

				{groups.length === 0 ? (
					<div
						style={{
							padding: "32px 16px",
							textAlign: "center",
							color: "#b8bcbf",
							fontSize: "15px",
						}}
					>
						{t("noGamesWithAchievements")}
					</div>
				) : (
					groups.map((group) =>
					{
						const isExpanded = expandedSystems.has(group.systemName);
						const sysPct = Math.round(group.percentage);

						return (
							<div
								key={group.systemName}
								style={{
									display: "flex",
									flexDirection: "column",
									gap: "8px",
								}}
							>
								<Focusable
									focusClassName="emuchievements-system-focused"
									onActivate={() => toggleSystemExpanded(group.systemName)}
									style={{
										display: "flex",
										flexDirection: "row",
										alignItems: "center",
										justifyContent: "space-between",
										gap: "12px",
										padding: "12px 16px",
										borderRadius: "6px",
										background: "rgba(255, 255, 255, 0.1)",
										border: "1px solid rgba(255, 255, 255, 0.1)",
										cursor: "pointer",
										boxSizing: "border-box",
										width: "100%",
									}}
								>
									<div
										style={{
											display: "flex",
											alignItems: "center",
											gap: "10px",
											minWidth: 0,
											flex: 1,
										}}
									>
										<span
											style={{
												display: "inline-flex",
												alignItems: "center",
												color: "#c7d5e0",
												fontSize: "13px",
												flexShrink: 0,
											}}
										>
											{isExpanded ? <FaChevronDown /> : <FaChevronRight />}
										</span>
										<span
											style={{
												fontSize: "16px",
												fontWeight: 600,
												color: "#ffffff",
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
											}}
										>
											{group.systemName}
										</span>
									</div>

									<span
										style={{
											fontSize: "13px",
											color: "#b8bcbf",
											flexShrink: 0,
											whiteSpace: "nowrap",
											fontVariantNumeric: "tabular-nums",
										}}
									>
										{`${formatGameCount(group.games.length)} · ${group.achieved.toLocaleString()}/${group.total.toLocaleString()} (${sysPct}%)`}
										{group.possibleScore > 0
											? ` · ${group.scoreAchieved.toLocaleString()}/${group.possibleScore.toLocaleString()} ${pointsLabel}`
											: ""}
									</span>
								</Focusable>

								{isExpanded && (
									<div
										style={{
											display: "flex",
											flexDirection: "column",
											gap: "6px",
											paddingLeft: "16px",
										}}
									>
										{group.games.map((game) => (
											<GameRow
												key={game.appId}
												game={game}
												pointsLabel={pointsLabel}
											/>
										))}
									</div>
								)}
							</div>
						);
					})
				)}
			</Focusable>
		</div>
	);
};
