import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { FeedbackType } from '../services/feedbackSanitize';
import type { Channel, Profile } from '../services/opinaSurvey';

interface FlyToTarget {
  lon: number;
  lat: number;
  zoom?: number;
}

/** Pre-fill for the feedback form (e.g. "Sugerir este spot" with coords). */
interface FeedbackPrefill {
  type: FeedbackType;
  text: string;
}

interface UIState {
  sidebarOpen: boolean;
  guideOpen: boolean;
  isMobile: boolean;
  flyToTarget: FlyToTarget | null;
  /** Where the row of the side panel under the pointer or the keyboard is (not persisted) */
  listHover: { lon: number; lat: number; offsetX?: number } | null;
  feedbackOpen: boolean;
  /** Transient pre-fill consumed by FeedbackModal on open (not persisted). */
  feedbackPrefill: FeedbackPrefill | null;
  setFeedbackPrefill: (prefill: FeedbackPrefill | null) => void;
  onboardingStep: number | null;
  onboardingCompleted: boolean;
  /** Requested sidebar tab — set by external components to switch tabs */
  requestedTab: string | null;
  /** FieldDrawer open state (mobile bottom sheet for conditions/alerts) */
  fieldDrawerOpen: boolean;
  setFieldDrawerOpen: (open: boolean) => void;
  toggleFieldDrawer: () => void;
  /** Active bottom nav tab (mobile only) */
  activeBottomTab: 'map' | 'spots' | 'datos' | 'prevision' | 'mas' | null;
  setActiveBottomTab: (tab: 'map' | 'spots' | 'datos' | 'prevision' | 'mas' | null) => void;
  /** Forecast panel expanded (overlay/fullscreen) */
  forecastPanelOpen: boolean;
  /** When set, ForecastPanel shows forecast for this spot instead of sector center */
  forecastPanelSpotId: string | null;
  setForecastPanelOpen: (open: boolean, spotId?: string | null) => void;
  /** Desktop sidebar collapsed to icon strip (persisted) */
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setFeedbackOpen: (open: boolean) => void;
  setRequestedTab: (tab: string | null) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleGuide: () => void;
  setGuideOpen: (open: boolean) => void;
  setIsMobile: (mobile: boolean) => void;
  setFlyToTarget: (target: FlyToTarget | null) => void;
  setListHover: (target: { lon: number; lat: number; offsetX?: number } | null) => void;
  setOnboardingStep: (step: number | null) => void;
  completeOnboarding: () => void;
  resetOnboarding: () => void;
  /** Alpha mode: marks a device of the team; nothing opens behind it today. Persisted. */
  alphaMode: boolean;
  toggleAlphaMode: () => void;
  setAlphaMode: (v: boolean) => void;
  /**
   * Simple mode (Plan B from earlier profile-onboarding exploration):
   * when true, the UI hides clutter (station markers, wind arrows,
   * ConditionsTicker, bottom layers toolbar) and reduces the sidebar to
   * essentials. Spots, buoys, reactive overlays (storm/fog/calima/ICA) and
   * sector selector stay visible. Default OFF for all users — opt-in toggle.
   * Persisted.
   */
  simpleMode: boolean;
  toggleSimpleMode: () => void;
  setSimpleMode: (v: boolean) => void;
  /** «En el campo» in Condiciones starts open: asked for in the welcome assistant, or left open last time. Persisted. */
  campoOpen: boolean;
  setCampoOpen: (v: boolean) => void;
  /** The «Opina» survey is open, and where its link came from (`?opina=<channel>`). Not persisted. */
  opinaChannel: Channel | null;
  setOpinaChannel: (channel: Channel | null) => void;
  /** Profile preset by the link (`?perfil=`); the reader can still change it. Never persisted. */
  opinaProfile: Profile | null;
  setOpinaProfile: (profile: Profile | null) => void;
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      sidebarOpen: false,
      guideOpen: false,
      isMobile: typeof window !== 'undefined' ? window.innerWidth < 768 : false,
      flyToTarget: null,
      listHover: null,
      feedbackOpen: false,
      feedbackPrefill: null,
      setFeedbackPrefill: (prefill) => set({ feedbackPrefill: prefill }),
      onboardingStep: null,
      onboardingCompleted: false,
      requestedTab: null,
      fieldDrawerOpen: false,
      setFieldDrawerOpen: (open) => set((s) => {
        if (open && s.isMobile) return { fieldDrawerOpen: true, sidebarOpen: false };
        return { fieldDrawerOpen: open };
      }),
      toggleFieldDrawer: () => set((s) => {
        if (!s.fieldDrawerOpen && s.isMobile) return { fieldDrawerOpen: true, sidebarOpen: false };
        return { fieldDrawerOpen: !s.fieldDrawerOpen };
      }),
      activeBottomTab: null,
      setActiveBottomTab: (tab) => set({ activeBottomTab: tab }),
      forecastPanelOpen: false,
      forecastPanelSpotId: null,
      setForecastPanelOpen: (open, spotId) => set((s) => {
        const newSpotId = open ? (spotId ?? null) : null;
        // Close sidebar on mobile when opening forecast panel
        if (open && s.isMobile) return { forecastPanelOpen: true, forecastPanelSpotId: newSpotId, sidebarOpen: false, fieldDrawerOpen: false };
        return { forecastPanelOpen: open, forecastPanelSpotId: newSpotId };
      }),
      sidebarCollapsed: true, // collapsed by default — map-first
      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      toggleSidebarCollapsed: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      setFeedbackOpen: (open) => set({ feedbackOpen: open }),
      setRequestedTab: (tab) => set({ requestedTab: tab }),
      toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
      setSidebarOpen: (open) => set({ sidebarOpen: open }),
      toggleGuide: () => set((s) => ({ guideOpen: !s.guideOpen })),
      setGuideOpen: (open) => set({ guideOpen: open }),
      setIsMobile: (mobile) => set({ isMobile: mobile }),
      setFlyToTarget: (target) => set({ flyToTarget: target }),
      setListHover: (listHover) => set({ listHover }),
      setOnboardingStep: (step) => set({ onboardingStep: step }),
      completeOnboarding: () => set({ onboardingStep: null, onboardingCompleted: true }),
      resetOnboarding: () => set({ onboardingStep: 0, onboardingCompleted: false }),
      alphaMode: false,
      toggleAlphaMode: () => set((s) => ({ alphaMode: !s.alphaMode })),
      setAlphaMode: (v) => set({ alphaMode: v }),
      // A new visitor starts in simple mode: spots with their verdict, stations
      // with their wind (without the source initials), the forecast and the
      // important warnings. The layer bar, charts and rankings stay one tap
      // away ("Avanzado"). Anyone who already has a
      // saved preference keeps it: persist only fills the default when no
      // value was ever stored.
      simpleMode: true,
      toggleSimpleMode: () => set((s) => ({ simpleMode: !s.simpleMode })),
      setSimpleMode: (v) => set({ simpleMode: v }),
      campoOpen: false,
      setCampoOpen: (v) => set({ campoOpen: v }),
      opinaChannel: null,
      setOpinaChannel: (channel) => set({ opinaChannel: channel }),
      opinaProfile: null,
      setOpinaProfile: (profile) => set({ opinaProfile: profile }),
    }),
    {
      name: 'meteomap-ui',
      partialize: (state) => ({
        onboardingCompleted: state.onboardingCompleted,
        alphaMode: state.alphaMode,
        simpleMode: state.simpleMode,
        campoOpen: state.campoOpen,
      }),
    },
  ),
);
