import { retryRead } from "@/src/lib/readRequest";
import { shouldRetryRead } from "@/src/lib/readRequest";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocalSearchParams } from "expo-router";
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  Animated,
  LayoutAnimation,
  Platform,
  UIManager,
  Modal,
  Pressable,
  ScrollView,
} from "react-native";
import { AppScreen } from "@/src/components/ScreenAmbient";
import { BookCover } from "@/src/components/BookCover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import * as Haptics from "expo-haptics";
import { fetchTargetingBookOptions, fetchTopCampaignsRange, type TopCampaignRow, type TargetingBookOption } from "@/src/lib/queries";
import {
  BIDDING_STRATEGY_OPTIONS,
  biddingStrategyLabel,
  isDynamicBiddingStrategy,
  matchesEntityStateFilter,
  normalizeBiddingStrategyCode,
  shouldShowActiveOrPausedWithData,
  statusLabel,
  type BiddingStrategyCode,
} from "@/src/lib/campaigns";
import { getCampaignStrategyCooldown, getPlacementAdjCooldown } from "@/src/lib/bidCooldown";
import { useApp } from "@/src/contexts/AppContext";
import { useAuth } from "@/src/contexts/AuthContext";
import { useTheme, acosTone, toneColor, useReduceMotion, dashboard, spacing, layout } from "@/src/lib/theme";
import { formatCurrency, formatPercent, formatInt } from "@/src/lib/format";
import {
  fetchCampaignApi,
  prefetchCampaignPlacementAdjustments,
  updateCampaign,
  updateCampaignState,
  type PlacementAdjustments,
} from "@/src/lib/mutations";
import { applyOptimisticEntityState, invalidateEntityStateQueries, revertOptimisticEntityState, useInvalidateAds } from "@/src/lib/invalidateAds";
import { TopBar } from "@/src/components/TopBar";
import {
  alertMutationError,
  assertNotViewingAsOtherUser,
  BidBudgetEditor,
  blockIfCannotWriteAmazon,
  EntityStateSwitch,
  MutationTap,
} from "@/src/components/Mutations";
import { EmptyState, RetryState, DenseMetricLine, FilterChrome, FilterSearchRow, FilterIconButton, ActiveFilterChip, ActiveFilterRow, ScreenSpinner, ListCard } from "@/src/components/Primitives";
import { bookColorKeyFor, fallbackBookColor } from "@/src/lib/bookColors";
import { IOSSearchBar, IOSSegmentedControl, SFSymbol } from "@/src/components/ios/Native";
import { TERMINAL_READ_TIMEOUT_SUBTITLE } from "@/src/lib/loadErrorCopy";
import { CAMPAIGNS_LIST_TIMEOUT_MS, isHomeQueryTimeout, TARGETING_BOOK_OPTIONS_TIMEOUT_MS, withQueryTimeout } from "@/src/lib/queryTimeout";
import { takePendingQaFilters } from "@/src/lib/qaCommand";
import { compareByAcosAscending, compareByAcosSpendImpressionsSync } from "@/src/lib/overviewWidgets";
import { loadCampaignsFilterMemory, normalizeBookAsinList, saveCampaignsFilterMemory } from "@/src/lib/filterMemory";
import {
  LIST_PERIOD_QUERY_CACHE,
  sortedProfileIds,
} from "@/src/lib/periodQuery";
import { countriesForSponsoredCampaign, marketplaceFlagsA11y } from "@/src/lib/bookMarketplaces";
import { useSponsoredMarketplaceIndex } from "@/src/lib/bookMarketplacesQuery";
import { CampaignMarketplaceFlags } from "@/src/components/MarketplaceFlags";
import { rowCurrencyOfProfile } from "@/src/lib/accountsUi";
import { filterTargetingBookOptions, unionCampaignIdsForBookAsins } from "@/src/lib/targetingBookFilter";

type PlacementField = keyof PlacementAdjustments;

const PLACEMENT_FIELDS: { key: PlacementField; label: string; title: string }[] = [
  { key: "top_of_search", label: "Top", title: "Top of search" },
  { key: "product_pages", label: "Product", title: "Product pages" },
  { key: "rest_of_search", label: "Rest", title: "Rest of search" },
];

function campaignVerdict(item: any): { label: string; tone: "good" | "warning" | "danger" | "inactive"; direction: "up" | "down" | "flat" } {
  const spend = Number(item.spend) || 0;
  const orders = Number(item.orders) || 0;
  const sales = Number(item.sales) || 0;
  const acos = Number(item.acos) || 0;
  if (spend > 0 && orders === 0) return { label: "Wasting spend", tone: "danger", direction: "down" };
  if (sales > 0 && acos > 35) return { label: "High ACoS", tone: "warning", direction: "down" };
  if (sales > 0) return { label: "Profitable", tone: "good", direction: "up" };
  return { label: "No spend yet", tone: "inactive", direction: "flat" };
}

function emptyCopy(search: string, stateFilter: StateFilter, bookFilterActive = false) {
  if (search.trim()) return { title: "No matching campaigns", subtitle: undefined as string | undefined };
  if (bookFilterActive) return { title: "No campaigns for selected books", subtitle: undefined as string | undefined };
  if (stateFilter === "enabled") return { title: "No active campaigns", subtitle: undefined as string | undefined };
  if (stateFilter === "paused") return { title: "No paused campaigns", subtitle: undefined as string | undefined };
  return { title: "No campaigns", subtitle: undefined as string | undefined };
}

function campaignA11yLabel(item: any, verdict: { label: string }, currency: string, marketplaceLabel?: string | null) {
  const state = statusLabel(item.state);
  const acos = Number(item.sales) > 0 ? formatPercent(Number(item.acos)) : "not available";
  const spend = formatCurrency(Number(item.spend) || 0, currency);
  const orders = formatInt(Number(item.orders) || 0);
  return [item.name, marketplaceLabel, state, verdict.label, `ACoS ${acos}`, `Spend ${spend}`, `${orders} orders`]
    .filter(Boolean)
    .join(", ");
}

if (Platform.OS === "android" && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

type StateFilter = "all" | "enabled" | "paused";
type SortKey = "top" | "spend" | "orders" | "acos" | "acos-low";

const SORT_CONFIG: { key: SortKey; label: string }[] = [
  { key: "top", label: "ROAS" },
  { key: "spend", label: "Spend" },
  { key: "orders", label: "Orders" },
  { key: "acos", label: "ACoS" },
  { key: "acos-low", label: "Low ACoS" },
];

function CampaignsListSeparator() {
  const t = useTheme();
  return <View style={{ height: t.layout.listGap }} />;
}

export default function CampaignsScreen() {
  const t = useTheme();
  const router = useRouter();
  const queryClient = useQueryClient();
  const reduceMotion = useReduceMotion();
  const { selectedProfileIds, primaryCurrency, dateRange, adminFilterUserId, isAdminViewer, entityCooldownHours, profiles, profilesLoading, profilesFetching, profilesError, refetchProfiles } = useApp();
  const marketplaceIndex = useSponsoredMarketplaceIndex();
  const { user, guestMode } = useAuth();
  const viewAsOtherUser = Boolean(adminFilterUserId && adminFilterUserId !== user?.id);
  const writeGuard = { guestMode, viewAsOtherUser };
  const invalidateAds = useInvalidateAds();
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState<StateFilter>("enabled");
  const [sortKey, setSortKey] = useState<SortKey>("acos");
  const [bookAsins, setBookAsins] = useState<string[]>([]);
  const memoryScope = `${user?.id ?? "guest"}:${adminFilterUserId ?? "self"}`;
  const params = useLocalSearchParams<{ flow?: string; sort?: string }>();
  const hydrationKey = `${memoryScope}:${params.flow ?? ""}`;
  const [hydratedScope, setHydratedScope] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [topChromeVisible, setTopChromeVisible] = useState(true);
  const topChromeVisibleRef = useRef(true);
  const [budgetEdit, setBudgetEdit] = useState<{ id: string; value: number; currency: string } | null>(null);
  const [placementAdj, setPlacementAdj] = useState<Record<string, PlacementAdjustments>>({});
  const [placementEdit, setPlacementEdit] = useState<{
    id: string;
    field: PlacementField;
    title: string;
    value: number;
  } | null>(null);
  const [strategyEdit, setStrategyEdit] = useState<{
    id: string;
    name: string;
    strategy: string | null;
  } | null>(null);

  useEffect(() => {
    let active = true;
    setSearch(""); setStateFilter("enabled"); setSortKey("acos"); setBookAsins([]);
    if (params.flow) {
      if (SORT_CONFIG.some((s) => s.key === params.sort)) setSortKey(params.sort as SortKey);
      setHydratedScope(hydrationKey);
      return;
    }
    const qa = takePendingQaFilters();
    if (qa) {
      if (qa.campaignsState) setStateFilter(qa.campaignsState);
      if (qa.campaignsSort) setSortKey(qa.campaignsSort);
      if (typeof qa.campaignsSearch === "string") setSearch(qa.campaignsSearch);
      if (qa.campaignsBookAsins) setBookAsins(normalizeBookAsinList(qa.campaignsBookAsins));
      if (qa.campaignsState || qa.campaignsSort || qa.campaignsSearch || qa.campaignsBookAsins) {
        console.log(
          `[inteliads:qa] campaigns filters state=${qa.campaignsState ?? "-"} sort=${qa.campaignsSort ?? "-"}`,
        );
      }
      setHydratedScope(hydrationKey);
      return;
    }
    void loadCampaignsFilterMemory(memoryScope)
      .then((mem) => {
        if (!active) return;
        if (mem.stateFilter === "all" || mem.stateFilter === "enabled" || mem.stateFilter === "paused") {
          setStateFilter(mem.stateFilter);
        }
        if (mem.sortKey && SORT_CONFIG.some((s) => s.key === mem.sortKey)) {
          setSortKey(mem.sortKey as SortKey);
        }
        setBookAsins(normalizeBookAsinList(mem.bookAsins));
      })
      .finally(() => {
        if (active) setHydratedScope(hydrationKey);
      });
    return () => {
      active = false;
    };
  }, [hydrationKey, memoryScope, params.flow, params.sort]);

  useEffect(() => {
    if (hydratedScope !== hydrationKey) return;
    void saveCampaignsFilterMemory({ sortKey, stateFilter, bookAsins }, memoryScope);
  }, [hydratedScope, hydrationKey, memoryScope, sortKey, stateFilter, bookAsins]);

  const scopeProfiles = useMemo(() => sortedProfileIds(selectedProfileIds), [selectedProfileIds]);
  const campaignsListKey = [
    "campaigns-list-range-v3",
    adminFilterUserId ?? "self",
    scopeProfiles,
    dateRange.start,
    dateRange.end,
    primaryCurrency,
  ] as const;

  const {
    data: campaigns = [],
    isPending,
    isError,
    error: campaignsError,
    isRefetching,
    isFetching,
    isPlaceholderData,
    refetch,
  } = useQuery({
    queryKey: campaignsListKey,
    queryFn: ({ signal }) =>
      withQueryTimeout(
        fetchTopCampaignsRange({
          profileIds: scopeProfiles,
          start: dateRange.start,
          end: dateRange.end,
          limit: 0,
          filterUserId: adminFilterUserId,
        }),
        CAMPAIGNS_LIST_TIMEOUT_MS,
        signal,
      ),
    enabled: scopeProfiles.length > 0,
    ...LIST_PERIOD_QUERY_CACHE,
    // Never warm from Overview top-80 — that painted a spend-biased subset as the full list.
    placeholderData: undefined,
    retry: shouldRetryRead,
  });

  const showBlockingSpinner = (isPending || !!isPlaceholderData) && campaigns.length === 0;
  const listUpdating = (isFetching || !!isPlaceholderData) && campaigns.length > 0 && !isError;
  const booksQ = useQuery({
    queryKey: ["campaign-filter-books", adminFilterUserId ?? "self", scopeProfiles],
    queryFn: ({ signal }) =>
      withQueryTimeout(
        fetchTargetingBookOptions(scopeProfiles, { filterUserId: adminFilterUserId }),
        TARGETING_BOOK_OPTIONS_TIMEOUT_MS,
        signal,
      ),
    enabled: scopeProfiles.length > 0 && (filterOpen || bookAsins.length > 0),
    staleTime: 60_000,
  });
  const bookOptions = booksQ.data ?? [];
  const bookFilterActive = bookAsins.length > 0;
  const selectedBooks = useMemo(() => {
    const selected = new Set(bookAsins);
    return bookOptions.filter((book) => selected.has(String(book.asin).toUpperCase()));
  }, [bookAsins, bookOptions]);
  const bookCampaignIds = useMemo(
    () => new Set(unionCampaignIdsForBookAsins(bookOptions, bookAsins)),
    [bookAsins, bookOptions],
  );

  const filtered = useMemo(() => {
    // Wait for book options before applying book filter — empty bookCampaignIds
    // while booksQ is loading would hide every campaign (false empty state).
    const bookReady = !bookFilterActive || booksQ.isSuccess;
    let arr = campaigns.filter((c) => {
      if (!shouldShowActiveOrPausedWithData(c as any, c.state)) return false;
      if (stateFilter !== "all" && !matchesEntityStateFilter(c.state, stateFilter)) return false;
      if (bookFilterActive && bookReady && !bookCampaignIds.has(String(c.id))) return false;
      if (search) return c.name.toLowerCase().includes(search.toLowerCase());
      return true;
    });
    return [...arr].sort((a, b) => {
      switch (sortKey) {
        case "spend":
          return b.spend - a.spend;
        case "orders":
          return b.orders - a.orders;
        case "top":
          return (b.roas ?? 0) - (a.roas ?? 0);
        case "acos-low":
        case "acos":
        default:
          return (sortKey === "acos-low" ? compareByAcosAscending : compareByAcosSpendImpressionsSync)(
            {
              total_acos: a.acos,
              total_spend: a.spend,
              total_sales: a.sales,
              total_impressions: a.impressions,
              metrics_updated_at: (a as any).metrics_updated_at,
              updated_at: (a as any).updated_at,
            },
            {
              total_acos: b.acos,
              total_spend: b.spend,
              total_sales: b.sales,
              total_impressions: b.impressions,
              metrics_updated_at: (b as any).metrics_updated_at,
              updated_at: (b as any).updated_at,
            },
          );
      }
    });
  }, [campaigns, search, stateFilter, sortKey, bookFilterActive, bookCampaignIds, booksQ.isSuccess]);

  useEffect(() => {
    if (!filtered.length) return;
    let cancelled = false;
    const missing = filtered
      .map((row) => String(row.id || ""))
      .filter((id) => id && placementAdj[id] == null)
      .slice(0, 40);
    if (!missing.length) return;
    void prefetchCampaignPlacementAdjustments(missing).then((map) => {
      if (cancelled || !Object.keys(map).length) return;
      setPlacementAdj((prev) => ({ ...map, ...prev }));
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered]);

  function animateList() {
    if (reduceMotion) return;
    LayoutAnimation.configureNext({
      duration: 280,
      update: { type: LayoutAnimation.Types.easeInEaseOut },
    });
  }

  function applySort(key: SortKey) {
    if (key === sortKey) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    animateList();
    setSortKey(key);
  }

  function applyStateFilter(f: StateFilter) {
    if (f === stateFilter) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    animateList();
    setStateFilter(f);
  }

  const onRefresh = async () => {
    setRefreshing(true);
    await refetch();
    setRefreshing(false);
  };

  const onListScroll = (event: { nativeEvent: { contentOffset: { y: number } } }) => {
    const y = event.nativeEvent.contentOffset.y;
    const nextVisible = topChromeVisibleRef.current ? y < 104 : y <= 28;
    if (nextVisible === topChromeVisibleRef.current) return;
    topChromeVisibleRef.current = nextVisible;
    if (!reduceMotion) LayoutAnimation.configureNext({ duration: 180, update: { type: LayoutAnimation.Types.easeInEaseOut } });
    setTopChromeVisible(nextVisible);
  };

  const openPlacementEditor = async (item: TopCampaignRow, field: PlacementField) => {
    if (blockIfCannotWriteAmazon(writeGuard)) return;
    try {
      let adj = placementAdj[item.id];
      if (!adj) {
        const api = await retryRead(() => fetchCampaignApi(item.id));
        adj = api.placementAdjustments ?? {};
        setPlacementAdj((prev) => ({ ...prev, [item.id]: adj! }));
      }
      const meta = PLACEMENT_FIELDS.find((entry) => entry.key === field);
      Haptics.selectionAsync();
      setPlacementEdit({
        id: item.id,
        field,
        title: meta?.title ?? "Placement",
        value: Number(adj[field] ?? 0),
      });
    } catch (error) {
      alertMutationError(error, "Placement bids aren't available right now. Try again in a moment.");
    }
  };

  const sortLabel = SORT_CONFIG.find((entry) => entry.key === sortKey)?.label ?? "ACoS";
  const sortActive = sortKey !== "acos";
  const bookFilterLabel = selectedBooks.length === 1 ? selectedBooks[0].title : bookAsins.length ? `${bookAsins.length} books` : null;
  const filtersActive = sortActive || bookFilterActive;
  const empty = emptyCopy(search, stateFilter, bookFilterActive);
  const showCount = search.trim().length > 0 || stateFilter !== "enabled" || filtersActive;

  if ((selectedProfileIds.length === 0 || profiles.length === 0) && (profilesLoading || profilesFetching || profilesError)) {
    return (
      <AppScreen>
        <TopBar />
        {profilesError ? (
          <RetryState title="Couldn't load accounts" subtitle="Account availability couldn't be verified."
            onRetry={() => void refetchProfiles()} retrying={profilesFetching} />
        ) : <ScreenSpinner />}
      </AppScreen>
    );
  }

  if (selectedProfileIds.length === 0) {
    return (
      <AppScreen>
        <TopBar
          rightAction={{
            icon: "add",
            testID: "campaign-create",
            onPress: () => router.push("/campaign/create"),
          }}
        />
        <EmptyState
          icon="business-outline"
          title={isAdminViewer ? "No Amazon account" : "No account connected"}
          subtitle={isAdminViewer ? "Pick a customer in the profile menu." : "Connect an Amazon account to see your campaigns."}
          action={isAdminViewer ? undefined : { label: "Connect account", onPress: () => router.push("/more/accounts") }}
        />
      </AppScreen>
    );
  }

  return (
    <AppScreen>
      {topChromeVisible ? <TopBar
        rightAction={{
          icon: "add",
          testID: "campaign-create",
          onPress: () => router.push("/campaign/create"),
        }}
      /> : null}

      {topChromeVisible ? <FilterChrome>
        <FilterSearchRow>
          <View style={{ flex: 1, minWidth: 0 }}>
            <IOSSearchBar
              testID="campaigns-search"
              placeholder="Search campaigns"
              value={search}
              onChangeText={setSearch}
            />
          </View>
          <FilterIconButton
            testID="campaigns-filter-btn"
            active={filtersActive}
            accessibilityLabel={filtersActive ? [bookFilterLabel, sortActive ? sortLabel : null].filter(Boolean).join(", ") : "Filter campaigns"}
            accessibilityHint="Opens book filters and sort options"
            onPress={() => setFilterOpen(true)}
          />
        </FilterSearchRow>
        <IOSSegmentedControl
          testID="campaigns-state-segments"
          value={stateFilter}
          onChange={applyStateFilter}
          options={[
            { key: "enabled", label: "Active", testID: "filter-state-enabled" },
            { key: "paused", label: "Paused", testID: "filter-state-paused" },
            { key: "all", label: "All", testID: "filter-state-all" },
          ]}
        />
        {filtersActive ? (
          <ActiveFilterRow>
            {bookFilterLabel ? (
              <ActiveFilterChip
                testID="campaigns-filter-chip-book"
                label={`Book: ${bookFilterLabel}`}
                accessibilityLabel={`Clear book filter. Currently ${bookFilterLabel}`}
                onPress={() => setBookAsins([])}
              />
            ) : null}
            {sortActive ? (
            <ActiveFilterChip
              testID="campaigns-filter-chip-sort"
              label={`Sort: ${sortLabel}`}
              accessibilityLabel={`Clear sort. Currently ${sortLabel}`}
              onPress={() => applySort("acos")}
            />
            ) : null}
          </ActiveFilterRow>
        ) : null}
        {showCount && !showBlockingSpinner && !isError ? (
          <Text style={[t.typography.caption1, { color: t.colors.text_tertiary }]}>
            {filtered.length === 1 ? "1 campaign" : `${filtered.length} campaigns`}
            {listUpdating ? " · updating" : ""}
          </Text>
        ) : null}
      </FilterChrome> : null}

      {showBlockingSpinner ? (
        <ScreenSpinner />
      ) : isError && campaigns.length === 0 ? (
        <RetryState
          title="Couldn't load campaigns"
          subtitle={
            isHomeQueryTimeout(campaignsError)
              ? TERMINAL_READ_TIMEOUT_SUBTITLE
              : "Check your connection and try again."
          }
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ padding: t.layout.pagePad, paddingBottom: t.layout.tabClearance }}
          initialNumToRender={16}
          maxToRenderPerBatch={20}
          windowSize={7}
          removeClippedSubviews={Platform.OS !== "ios"}
          onScroll={onListScroll}
          scrollEventThrottle={16}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={t.colors.tone_primary} />
          }
          ItemSeparatorComponent={CampaignsListSeparator}
          ListEmptyComponent={<EmptyState icon="megaphone-outline" title={empty.title} subtitle={empty.subtitle} />}
          ListFooterComponent={null}
          // Complete period list via fetchTopCampaignsRange(limit: 0) — no silent 500 cap.
          renderItem={({ item }) => {
            const colorKey = bookColorKeyFor(item);
            const campaignColor = colorKey ? fallbackBookColor(colorKey) : t.colors.tone_primary;
            const verdict = campaignVerdict(item);
            const strategy = biddingStrategyLabel(item.bidding_strategy);
            const settingsCooldown = getCampaignStrategyCooldown(item, entityCooldownHours);
            const placementCooldown = getPlacementAdjCooldown(item, entityCooldownHours);
            const marketplaceCountries = countriesForSponsoredCampaign(marketplaceIndex, item);
            const rowCurrency = rowCurrencyOfProfile(profiles, item.amazon_profile_id, primaryCurrency);
            const openDetails = () => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              router.push({ pathname: "/campaign/[id]", params: { id: item.id, childState: "enabled" } });
            };
            const openStrategy = () => {
              if (blockIfCannotWriteAmazon(writeGuard)) return;
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
              setStrategyEdit({ id: item.id, name: item.name, strategy: item.bidding_strategy });
            };
            return (
              <AnimatedCard
                key={item.id}
                onPress={openDetails}
                onLongPress={openStrategy}
                delayLongPress={380}
              >
                <ListCard compact>
                  <View style={styles.leadRow}>
                    <View onStartShouldSetResponder={() => true} style={styles.switchWell}>
                      <EntityStateSwitch
                        enabled={item.state === "enabled"}
                        compact={false}
                        noun="campaign"
                        testID={`campaign-state-${item.id}`}
                        onChange={async (next) => {
                          assertNotViewingAsOtherUser(viewAsOtherUser);
                          const previous = applyOptimisticEntityState(queryClient, "campaign", item.id, next);
                          try {
                            await updateCampaignState(item.id, next ? "enabled" : "paused");
                            void invalidateEntityStateQueries(queryClient, "campaign");
                          } catch (error) {
                            revertOptimisticEntityState(queryClient, "campaign", item.id, previous);
                            throw error;
                          }
                        }}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <View style={styles.titleRow}>
                        <TouchableOpacity
                          testID={`campaign-row-${item.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={campaignA11yLabel(item, verdict, rowCurrency, marketplaceFlagsA11y(marketplaceCountries))}
                          accessibilityHint="Opens campaign details. Long press to change bidding strategy."
                          onPress={openDetails}
                          onLongPress={openStrategy}
                          delayLongPress={380}
                          style={{ flex: 1, minWidth: 0, minHeight: 44, justifyContent: "center" }}
                        >
                        <Text
                          style={[t.typography.callout, { color: t.colors.text_primary, fontWeight: "600", minWidth: 0 }]}
                          numberOfLines={1}
                        >
                          {item.name}
                        </Text>
                        </TouchableOpacity>
                        <CampaignMarketplaceFlags
                          index={marketplaceIndex}
                          profiles={profiles}
                          campaign={item}
                          style={[t.typography.callout, { flexShrink: 0 }]}
                        />
                        <View onStartShouldSetResponder={() => true}>
                          <TouchableOpacity
                            testID={`campaign-budget-${item.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={
                              item.budget != null
                                ? `Daily budget ${formatCurrency(Number(item.budget), rowCurrency)}. Double tap to edit.`
                                : "No budget set. Double tap to edit."
                            }
                            accessibilityHint="Opens the budget editor. Saving writes Amazon Ads."
                            activeOpacity={0.7}
                            onPress={() => {
                              if (blockIfCannotWriteAmazon(writeGuard)) return;
                              Haptics.selectionAsync();
                              setBudgetEdit({ id: item.id, value: Number(item.budget) || 0, currency: rowCurrency });
                            }}
                            style={[
                              styles.budgetChip,
                              {
                                backgroundColor: t.colors.tone_primary + "12",
                                borderColor: t.colors.tone_primary + "44",
                              },
                            ]}
                          >
                            <SFSymbol name="pencil" size={11} color={t.colors.tone_primary} />
                            <Text style={[t.typography.caption1, { color: t.colors.text_primary, fontWeight: "700" }]}>
                              {item.budget != null
                                ? `${formatCurrency(Number(item.budget), rowCurrency, { compact: true })}/d`
                                : "Set…"}
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                      <View style={styles.metaRow}>
                        <CampaignVerdictBadge verdict={verdict} t={t} />
                        <TouchableOpacity
                          testID={`campaign-strategy-${item.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={`Bidding strategy: ${strategy}${settingsCooldown.isInCooldown ? ", cooldown" : ""}`}
                          accessibilityHint="Opens bidding strategy options. Selecting an option writes Amazon Ads."
                          activeOpacity={0.7}
                          style={styles.strategyButton}
                          onPress={() => {
                            if (blockIfCannotWriteAmazon(writeGuard)) return;
                            Haptics.selectionAsync();
                            setStrategyEdit({
                              id: item.id,
                              name: item.name,
                              strategy: item.bidding_strategy,
                            });
                          }}
                        >
                          <Text
                            style={[
                              t.typography.caption2,
                              {
                                color: settingsCooldown.isInCooldown
                                  ? t.colors.tone_warning
                                  : isDynamicBiddingStrategy(item.bidding_strategy)
                                    ? t.colors.tone_primary
                                    : t.colors.text_secondary,
                                fontWeight: "600",
                                flexShrink: 1,
                              },
                            ]}
                          >
                            {strategy}
                            {settingsCooldown.isInCooldown ? " · Cooldown" : ""}
                          </Text>
                          <SFSymbol name="chevron.right" size={10} color={t.colors.text_tertiary} />
                        </TouchableOpacity>
                      </View>
                      <DenseMetricLine
                        items={[
                          {
                            label: "ACoS",
                            value: item.sales > 0 ? formatPercent(item.acos ?? 0) : "-",
                            color: toneColor(acosTone(item.acos ?? 0), t.colors),
                          },
                          { label: "Spend", value: formatCurrency(item.spend, rowCurrency, { compact: true }) },
                          { label: "Impr", value: formatInt(Number(item.impressions) || 0) },
                          { label: "Clicks", value: formatInt(Number(item.clicks) || 0) },
                          { label: "Ord", value: formatInt(item.orders) },
                        ]}
                      />
                      <PlacementSharePills
                        item={item}
                        adjustments={placementAdj[item.id]}
                        cooldown={placementCooldown}
                        cooldownHours={entityCooldownHours}
                        onEdit={(field) => void openPlacementEditor(item, field)}
                      />
                    </View>
                  </View>
                </ListCard>
              </AnimatedCard>
            );
          }}
        />
      )}

      <BidBudgetEditor
        visible={budgetEdit != null}
        title="Daily budget"
        value={budgetEdit?.value ?? 0}
        currency={budgetEdit?.currency ?? primaryCurrency}
        kind="money"
        testID={budgetEdit ? `campaign-budget-editor-${budgetEdit.id}` : undefined}
        onClose={() => setBudgetEdit(null)}
        onSave={async (next) => {
          if (!budgetEdit) return;
          if (blockIfCannotWriteAmazon(writeGuard)) return;
          await updateCampaign(budgetEdit.id, { budget: next });
          await invalidateAds(["campaign-api", "campaign"]);
          await refetch();
        }}
      />

      <BidBudgetEditor
        visible={placementEdit != null}
        title={`${placementEdit?.title ?? "Placement"} %`}
        value={placementEdit?.value ?? 0}
        kind="percent"
        min={0}
        max={900}
        testID={placementEdit ? `campaign-placement-editor-${placementEdit.id}` : undefined}
        onClose={() => setPlacementEdit(null)}
        onSave={async (next) => {
          if (!placementEdit) return;
          if (blockIfCannotWriteAmazon(writeGuard)) return;
          // Patch only the edited field — never default missing siblings to 0.
          const payload: PlacementAdjustments = { [placementEdit.field]: next };
          await updateCampaign(placementEdit.id, { placementAdjustments: payload });
          setPlacementAdj((prev) => ({
            ...prev,
            [placementEdit.id]: { ...(prev[placementEdit.id] ?? {}), ...payload },
          }));
          await invalidateAds(["campaign-api", "campaign"]);
          await refetch();
        }}
      />

      <Modal
        visible={strategyEdit != null}
        animationType="slide"
        presentationStyle={Platform.OS === "ios" ? "pageSheet" : undefined}
        transparent={Platform.OS !== "ios"}
        onRequestClose={() => setStrategyEdit(null)}
      >
        {Platform.OS === "ios" ? (
          <View style={[styles.filterSheet, { backgroundColor: t.colors.background_secondary }]}>
            <BiddingStrategySheet
              t={t}
              campaignName={strategyEdit?.name ?? ""}
              current={strategyEdit?.strategy ?? null}
              onClose={() => setStrategyEdit(null)}
              onPick={async (code) => {
                if (!strategyEdit) return;
                if (blockIfCannotWriteAmazon(writeGuard)) return;
                try {
                  await updateCampaign(strategyEdit.id, { biddingStrategy: code });
                  setStrategyEdit(null);
                  await invalidateAds(["campaign-api", "campaign"]);
                  await refetch();
                } catch (error) {
                  alertMutationError(error, "Couldn't update bidding strategy.");
                }
              }}
            />
          </View>
        ) : (
          <Pressable style={[styles.filterOverlay, { backgroundColor: t.colors.overlay }]} onPress={() => setStrategyEdit(null)}>
            <Pressable
              style={[styles.filterSheetAndroid, { backgroundColor: t.colors.background_secondary }]}
              onPress={(event) => event.stopPropagation()}
            >
              <BiddingStrategySheet
                t={t}
                campaignName={strategyEdit?.name ?? ""}
                current={strategyEdit?.strategy ?? null}
                onClose={() => setStrategyEdit(null)}
                onPick={async (code) => {
                  if (!strategyEdit) return;
                  if (blockIfCannotWriteAmazon(writeGuard)) return;
                  try {
                    await updateCampaign(strategyEdit.id, { biddingStrategy: code });
                    setStrategyEdit(null);
                    await invalidateAds(["campaign-api", "campaign"]);
                    await refetch();
                  } catch (error) {
                    alertMutationError(error, "Couldn't update bidding strategy.");
                  }
                }}
              />
            </Pressable>
          </Pressable>
        )}
      </Modal>

      <Modal
        visible={filterOpen}
        animationType="slide"
        presentationStyle={Platform.OS === "ios" ? "pageSheet" : undefined}
        transparent={Platform.OS !== "ios"}
        onRequestClose={() => setFilterOpen(false)}
      >
        {Platform.OS === "ios" ? (
          <View style={[styles.filterSheet, { backgroundColor: t.colors.background_secondary }]}>
            <SortSheetBody t={t} sortKey={sortKey} bookAsins={bookAsins} bookOptions={bookOptions} booksLoading={booksQ.isLoading} onBookAsins={setBookAsins} onSort={applySort} onDone={() => setFilterOpen(false)} />
          </View>
        ) : (
          <Pressable style={[styles.filterOverlay, { backgroundColor: t.colors.overlay }]} onPress={() => setFilterOpen(false)}>
            <Pressable
              style={[styles.filterSheetAndroid, { backgroundColor: t.colors.background_secondary }]}
              onPress={(event) => event.stopPropagation()}
            >
              <SortSheetBody t={t} sortKey={sortKey} bookAsins={bookAsins} bookOptions={bookOptions} booksLoading={booksQ.isLoading} onBookAsins={setBookAsins} onSort={applySort} onDone={() => setFilterOpen(false)} />
            </Pressable>
          </Pressable>
        )}
      </Modal>
    </AppScreen>
  );
}

function SortSheetBody({
  t,
  sortKey,
  bookAsins,
  bookOptions,
  booksLoading,
  onBookAsins,
  onSort,
  onDone,
}: {
  t: any;
  sortKey: SortKey;
  bookAsins: string[];
  bookOptions: TargetingBookOption[];
  booksLoading: boolean;
  onBookAsins: (asins: string[]) => void;
  onSort: (key: SortKey) => void;
  onDone: () => void;
}) {
  const [bookQuery, setBookQuery] = useState("");
  const shownBooks = useMemo(() => filterTargetingBookOptions(bookOptions, bookQuery), [bookOptions, bookQuery]);
  const selected = useMemo(() => new Set(bookAsins), [bookAsins]);
  const toggleBook = (asin: string) => {
    const id = asin.toUpperCase();
    onBookAsins(selected.has(id) ? bookAsins.filter((value) => value !== id) : normalizeBookAsinList([...bookAsins, id]));
  };
  return (
    <>
      <View style={styles.filterSheetHeader}>
        <Text style={[t.typography.headline, { color: t.colors.text_primary }]}>Filter</Text>
        <TouchableOpacity
          testID="campaigns-filter-done"
          accessibilityRole="button"
          accessibilityLabel="Done"
          onPress={onDone}
          hitSlop={4}
          style={styles.sheetDone}
        >
          <Text style={[t.typography.body, { color: t.colors.tone_primary }]}>Done</Text>
        </TouchableOpacity>
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={[styles.filterSheetBody, { gap: spacing.sm }]} keyboardShouldPersistTaps="handled">
        <Text style={[t.typography.footnote, { color: t.colors.text_secondary }]}>Books</Text>
        <IOSSearchBar placeholder="Search books or ASIN" value={bookQuery} onChangeText={setBookQuery} />
        <TouchableOpacity
          accessibilityRole="button"
          onPress={() => onBookAsins([])}
          style={[styles.bookFilterRow, { borderColor: !bookAsins.length ? t.colors.tone_primary : t.colors.separator, backgroundColor: !bookAsins.length ? `${t.colors.tone_primary}14` : t.colors.background_tertiary }]}
        >
          <Text style={[t.typography.callout, { color: !bookAsins.length ? t.colors.tone_primary : t.colors.text_primary, fontWeight: "700" }]}>All books</Text>
          <SFSymbol name={!bookAsins.length ? "checkmark.circle.fill" : "circle"} size={20} color={!bookAsins.length ? t.colors.tone_primary : t.colors.text_tertiary} />
        </TouchableOpacity>
        {shownBooks.map((book) => {
          const active = selected.has(book.asin.toUpperCase());
          return (
            <TouchableOpacity
              key={book.asin}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: active }}
              onPress={() => toggleBook(book.asin)}
              style={[styles.bookFilterRow, { borderColor: active ? t.colors.tone_primary : t.colors.separator, backgroundColor: active ? `${t.colors.tone_primary}14` : t.colors.background_tertiary }]}
            >
              <BookCover uri={book.image_url} asin={book.asin} size="xs" recyclingKey={book.asin} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={2} style={[t.typography.callout, { color: t.colors.text_primary, fontWeight: "600" }]}>{book.title}</Text>
                <Text style={[t.typography.caption2, { color: t.colors.text_tertiary }]}>{book.asin} · {book.campaignCount ?? book.campaignIds.length} camp.</Text>
              </View>
              <SFSymbol name={active ? "checkmark.square.fill" : "square"} size={20} color={active ? t.colors.tone_primary : t.colors.text_tertiary} />
            </TouchableOpacity>
          );
        })}
        {booksLoading ? <Text style={[t.typography.caption1, { color: t.colors.text_tertiary }]}>Loading books…</Text> : null}
        <Text style={[t.typography.footnote, { color: t.colors.text_secondary, marginTop: spacing.md }]}>Sort</Text>
        <IOSSegmentedControl
          testID="campaigns-sort-segments"
          value={sortKey}
          onChange={onSort}
          options={SORT_CONFIG.map((sc) => ({ key: sc.key, label: sc.label, testID: `filter-sort-${sc.key}` }))}
        />
      </ScrollView>
    </>
  );
}

function BiddingStrategySheet({
  t,
  campaignName,
  current,
  onClose,
  onPick,
}: {
  t: any;
  campaignName: string;
  current: string | null;
  onClose: () => void;
  onPick: (code: BiddingStrategyCode) => Promise<void>;
}) {
  const currentCode = normalizeBiddingStrategyCode(current);
  const [saving, setSaving] = useState<BiddingStrategyCode | null>(null);
  return (
    <>
      <View style={styles.filterSheetHeader}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[t.typography.headline, { color: t.colors.text_primary }]}>Bidding strategy</Text>
          <Text style={[t.typography.caption1, { color: t.colors.text_secondary, marginTop: 2 }]} numberOfLines={1}>
            {campaignName}
          </Text>
        </View>
        <TouchableOpacity
          testID="campaigns-strategy-done"
          accessibilityRole="button"
          accessibilityLabel="Done"
          onPress={onClose}
          hitSlop={4}
          style={styles.sheetDone}
        >
          <Text style={[t.typography.body, { color: t.colors.tone_primary }]}>Done</Text>
        </TouchableOpacity>
      </View>
      <View style={[styles.filterSheetBody, { gap: 10 }]}>
        {BIDDING_STRATEGY_OPTIONS.map((opt) => {
          const selected = currentCode === opt.code;
          return (
            <TouchableOpacity
              key={opt.code}
              testID={`campaign-strategy-option-${opt.code}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`${opt.label}. ${opt.hint}`}
              disabled={saving != null}
              onPress={() => {
                if (selected) {
                  onClose();
                  return;
                }
                setSaving(opt.code);
                void onPick(opt.code).finally(() => setSaving(null));
              }}
              style={[
                styles.strategyOption,
                {
                  borderColor: selected ? t.colors.tone_primary : t.colors.separator,
                  backgroundColor: selected ? t.colors.tone_primary + "14" : t.colors.background_tertiary,
                },
              ]}
            >
              <Text style={[t.typography.callout, { color: t.colors.text_primary, fontWeight: "700" }]}>
                {opt.label}
                {saving === opt.code ? "…" : ""}
              </Text>
              <Text style={[t.typography.caption1, { color: t.colors.text_secondary, marginTop: 2 }]}>{opt.hint}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </>
  );
}

function AnimatedCard({
  children,
  onPress,
  onLongPress,
  delayLongPress,
}: {
  children: React.ReactNode;
  onPress: () => void;
  onLongPress?: () => void;
  delayLongPress?: number;
}) {
  const reduceMotion = useReduceMotion();
  const scale = useRef(new Animated.Value(1)).current;

  return (
    <Animated.View style={{ transform: [{ scale }] }}>
      <TouchableOpacity
        accessible={false}
        activeOpacity={1}
        delayLongPress={delayLongPress}
        onPressIn={() => {
          if (reduceMotion) return;
          Animated.spring(scale, { toValue: 0.968, useNativeDriver: true, damping: 20, stiffness: 450 }).start();
        }}
        onPressOut={() => {
          if (reduceMotion) return;
          Animated.spring(scale, { toValue: 1, useNativeDriver: true, damping: 15, stiffness: 320 }).start();
        }}
        onPress={onPress}
        onLongPress={onLongPress}
      >
        {children}
      </TouchableOpacity>
    </Animated.View>
  );
}

function CampaignVerdictBadge({
  verdict,
  t,
}: {
  verdict: { label: string; tone: "good" | "warning" | "danger" | "inactive"; direction: "up" | "down" | "flat" };
  t: ReturnType<typeof useTheme>;
}) {
  const col = toneColor(verdict.tone, t.colors);
  const up = verdict.direction === "up";
  const down = verdict.direction === "down";
  return (
    <View
      accessibilityLabel={verdict.label}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        paddingHorizontal: up ? 8 : 7,
        paddingVertical: 3,
        borderRadius: up ? 999 : 7,
        backgroundColor: up ? col + "1F" : down ? "transparent" : t.colors.background_tertiary,
        borderWidth: down ? StyleSheet.hairlineWidth * 2 : 0,
        borderColor: down ? col : "transparent",
      }}
    >
      {up ? <SFSymbol name="arrow.up.right" size={10} color={col} /> : null}
      {down ? <SFSymbol name="arrow.down.right" size={10} color={col} /> : null}
      <Text style={[t.typography.caption2, { color: col, fontWeight: "700" }]}>{verdict.label}</Text>
    </View>
  );
}

function PlacementSharePills({
  item,
  adjustments,
  cooldown,
  cooldownHours,
  onEdit,
}: {
  item: any;
  adjustments?: PlacementAdjustments;
  cooldown?: ReturnType<typeof getPlacementAdjCooldown> | null;
  /** Settings-backed entity cooldown hours — required for per-slot recompute. */
  cooldownHours?: number;
  onEdit: (field: PlacementField) => void;
}) {
  return (
    <View onStartShouldSetResponder={() => true} style={styles.placementTaps}>
      {PLACEMENT_FIELDS.map((field) => (
        <MutationTap
          key={field.key}
          testID={`campaign-placement-${field.key}-${item.id}`}
          label={field.label}
          accessibilityLabel={`${field.title} placement bid, ${adjustments ? (
            adjustments[field.key] == null || !Number.isFinite(Number(adjustments[field.key]))
              ? "unavailable"
              : formatPercent(Number(adjustments[field.key]), 0)
          ) : "not loaded"}`}
          compact
          value={
            adjustments
              ? adjustments[field.key] == null || !Number.isFinite(Number(adjustments[field.key]))
                ? "-"
                : formatPercent(Number(adjustments[field.key]), 0)
              : "Load"
          }
          cooldown={
            // Per-slot stamp with settings hours — never default hours via undefined.
            getPlacementAdjCooldown(item, cooldownHours, Date.now(), field.key) ??
            cooldown ??
            undefined
          }
          onPress={() => onEdit(field.key)}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  sheetDone: {
    minHeight: layout.minTap,
    justifyContent: "center",
    paddingHorizontal: spacing.sm,
  },
  filterSheet: { flex: 1 },
  filterSheetAndroid: {
    borderTopLeftRadius: dashboard.cardRadius,
    borderTopRightRadius: dashboard.cardRadius,
    paddingBottom: spacing.xxl,
  },
  filterOverlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  filterSheetHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  filterSheetBody: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  bookFilterRow: {
    minHeight: layout.minTap,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  cardHeader: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm },
  leadRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  switchWell: { minWidth: 64, minHeight: layout.minTap, alignItems: "center", justifyContent: "center" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    marginTop: 2,
  },
  budgetChip: {
    minHeight: layout.minTap,
    minWidth: layout.minTap,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  strategyButton: {
    minHeight: layout.minTap,
    minWidth: layout.minTap,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: spacing.xs,
    flexShrink: 1,
  },
  placementTaps: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 6,
  },
  campaignMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  metricsRow: {
    flexDirection: "row",
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  strategyOption: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
