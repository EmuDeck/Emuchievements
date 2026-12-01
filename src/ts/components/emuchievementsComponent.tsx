import { useEffect, useState, VFC } from "react";
import
{
	Field,
	Navigation,
	PanelSection,
	PanelSectionRow,
	ProgressBar
} from "@decky/ui";
import { useEmuchievementsState } from "../hooks/achievementsContext";
import { FaArrowLeft, FaCog, FaSync, FaTrash } from "react-icons/fa";
import { useTranslations } from "../useTranslations";
import React from "react";
import { StyledButtonItem } from "./styleWrapper";
import { SettingsComponent } from "./settingsComponent";

export const SettingsButton: VFC<{ onOpen: () => void }> = ({ onOpen }) =>
{
	const t = useTranslations();

	return (
		<StyledButtonItem onClick={onOpen}>
			<FaCog />
			{t("settings")}
		</StyledButtonItem>
	);
};

export const RefreshButton: VFC = () =>
{
	const t = useTranslations();
	const { refresh } = useEmuchievementsState();

	return (
		<StyledButtonItem onClick={() => 
		{
			void refresh();
		}}
		>
			<FaSync />
			{t("refresh")}
		</StyledButtonItem>
	);
};

export const CacheButton: VFC = () =>
{
	const t = useTranslations();
	const { managers: { achievementManager } } = useEmuchievementsState();

	return (
		<StyledButtonItem onClick={() => 
		{
			achievementManager.clearCache();
			void achievementManager.saveCache();
		}}
		>
			<FaTrash />
			{t("clear")}
		</StyledButtonItem>
	);
};

export const LoadingProgressBar: VFC = () =>
{
	const t = useTranslations();
	const { loadingData } = useEmuchievementsState();
	const count = !loadingData.fetching ? `${loadingData.processed}/${loadingData.total}` : "";
	return (
		<div style={{
			display: "flex",
			flexDirection: "column",
			gap: "4px",
			width: "100%",
			minWidth: 0,
			boxSizing: "border-box"
		}}>
			<div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
				<div style={{ fontWeight: "bold" }}>{t("loading")}</div>
				<div style={{ flexShrink: 0, fontSize: "12px", opacity: 0.8 }}>{count}</div>
			</div>
			{loadingData.game ? (
				<div style={{
					whiteSpace: "nowrap",
					overflow: "hidden",
					textOverflow: "ellipsis",
					width: "100%",
					fontSize: "13px"
				}}>
					{loadingData.game}
				</div>
			) : undefined}
			<ProgressBar
				nProgress={loadingData.percentage}
				indeterminate={loadingData.fetching} />
			<div style={{
				fontSize: "12px",
				opacity: 0.8,
				wordBreak: "break-all",
				color: loadingData.errored ? "red" : undefined
			}}>
				{loadingData.errored ? <>{t("error")}<br /></> : undefined}
				{loadingData.description}
			</div>
		</div>
	);
};

export const GameList: VFC = () =>
{
	const { apps, managers: { achievementManager } } = useEmuchievementsState();
	const [appIds, setAppIds] = useState<number[]>();
	useEffect(() =>
	{
		apps.then(setAppIds);
	});

	return <>{appIds?.map(appId =>
	{
		// Fetch all the achievements for each appId.
		const achievements = achievementManager.fetchAchievementsProgress(appId);
		// If there are achievements, render them in a progress bar.
		if (!!achievements)
		{
			return (
				<PanelSectionRow key={appId}>
					<Field
						focusable
						highlightOnFocus
						bottomSeparator="none"
						padding="none"
						childrenLayout="below"
						childrenContainerWidth="max"
						spacingBetweenLabelAndChild="none"
						label={
							<div style={{
								whiteSpace: "nowrap",
								overflow: "hidden",
								textOverflow: "ellipsis",
								width: "100%",
								lineHeight: "1.2",
								paddingTop: "2px"
							}}>
								{appStore.GetAppOverviewByAppID(appId).display_name}
							</div>
						}
						onActivate={() =>
						{
							Navigation.Navigate(`/library/app/${appId}/achievements/my/individual`);
							Navigation.CloseSideMenus();
						}}>
						<div style={{
							display: "flex",
							alignItems: "center",
							gap: "8px",
							width: "100%",
							boxSizing: "border-box",
							paddingRight: "8px",
							paddingBottom: "2px"
						}}>
							<div style={{ flex: 1, minWidth: 0 }}>
								<ProgressBar focusable={false} nProgress={achievements.percentage} />
							</div>
							<div style={{ flexShrink: 0, fontSize: "12px", opacity: 0.8 }}>
								{`${achievements.achieved}/${achievements.total}`}
							</div>
						</div>
					</Field>
				</PanelSectionRow>
			);
		} else return undefined;
	})}</>;
};

export const EmuchievementsComponent: VFC = () =>
{
	const { loadingData } = useEmuchievementsState();
	const [showSettings, setShowSettings] = useState(false);

	// Settings are shown inside the side panel: pages registered through routerHook
	// rendered blank after Steam's UI update.
	if (showSettings)
	{
		return (
			<>
				<PanelSection>
					<PanelSectionRow>
						<StyledButtonItem onClick={() => setShowSettings(false)}>
							<FaArrowLeft />
							Back
						</StyledButtonItem>
					</PanelSectionRow>
				</PanelSection>
				<SettingsComponent />
			</>
		);
	}

	return (
		loadingData.globalLoading ?
			<PanelSection>
				<PanelSectionRow>
					<SettingsButton onOpen={() => setShowSettings(true)} />
				</PanelSectionRow>
				<PanelSectionRow>
					<LoadingProgressBar />
				</PanelSectionRow>
			</PanelSection> : (loadingData.errored ?
				<PanelSection>
					<PanelSectionRow>
						<SettingsButton onOpen={() => setShowSettings(true)} />
					</PanelSectionRow>
					<PanelSectionRow>
						<RefreshButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<CacheButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<LoadingProgressBar />
					</PanelSectionRow>
				</PanelSection> :
				<PanelSection>
					<PanelSectionRow>
						<SettingsButton onOpen={() => setShowSettings(true)} />
					</PanelSectionRow>
					<PanelSectionRow>
						<RefreshButton />
					</PanelSectionRow>
					<PanelSectionRow>
						<CacheButton />
					</PanelSectionRow>
					<GameList />
				</PanelSection>)
	);
};