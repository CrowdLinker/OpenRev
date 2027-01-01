// OpenRev for React Native and Expo: screens, goals, deep links and web-to-app attribution.
// crypto.getRandomValues for the visitor and session ids: React Native has no secure random source of its own.
import "react-native-get-random-values";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useSyncExternalStore } from "react";
import { AppState, Dimensions, Linking, NativeModules, Platform } from "react-native";
import { createClient, VERSION } from "./core.js";
import { createFormSheet } from "./form.js";

export { VERSION };

let client = null;
/** The last screen recorded for each navigation ref. */
const screens = new WeakMap();
const warn = () => console.warn("[OpenRev] Call OpenRev.init() first");

function locale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return undefined;
  }
}

function platformInfo() {
  const { width, height } = Dimensions.get("window");
  const tablet = Platform.OS === "ios" ? !!Platform.isPad : Math.min(width, height) >= 600;
  return {
    os: Platform.OS,
    // Android's Platform.Version is the API level; Release is the version people know ("14").
    osVersion: Platform.OS === "android" ? String(Platform.constants?.Release ?? Platform.Version) : String(Platform.Version),
    device: tablet ? "tablet" : "phone",
    screenWidth: Math.round(width),
    language: locale(),
  };
}

/** The native part of this package. Missing in Expo Go, on the web, and in an app that wasn't built again since 0.2. */
function installReader({ appleAds = false, applePostbacks = false }) {
  const native = NativeModules.OpenRevInstall;
  if (!native?.read) return undefined;
  // Later, the app may have set a conversion value of its own.
  return (first) => native.read({ appleAds: !!appleAds, applePostbacks: !!applePostbacks && first });
}

const OpenRev = {
  /**
   * Starts tracking. Options: host, websiteId, appId (bundle id or package name), appVersion, debug,
   * deepLinks (default true: reads the link that opened the app, and later ones), storage (default AsyncStorage),
   * appleAds and applePostbacks (default false: see docs/tracking/app-installs.md).
   */
  init(options) {
    if (client) return client;
    const deepLinks = options.deepLinks !== false;
    client = createClient({
      storage: AsyncStorage,
      platform: platformInfo(),
      readInstall: installReader(options),
      initialURL: deepLinks ? Linking.getInitialURL().catch(() => null) : null,
      ...options,
    });
    if (deepLinks) Linking.addEventListener("url", ({ url }) => void client.handleURL(url).catch(() => {}));
    // Started in the background, by a push notification for example: that isn't time in the app.
    if (AppState.currentState === "background") client.background();
    AppState.addEventListener("change", (state) => {
      if (state === "active") client.foreground();
      else if (state === "background") client.background();
    });
    return client;
  },
  screen: (name) => (client ? client.screen(name) : warn()),
  track: (name, props) => (client ? client.track(name, props) : warn()),
  identify: (user) => (client ? client.identify(user) : warn()),
  payment: (hint) => (client ? client.payment(hint) : warn()),
  handleURL: (url) => (client ? client.handleURL(url) : warn()),
  setInstallReferrer: (referrer) => (client ? client.setInstallReferrer(referrer) : warn()),
  optOut: (value) => (client ? client.optOut(value) : warn()),
  visitorId: () => (client ? client.visitorId() : Promise.resolve(null)),
  sessionId: () => (client ? client.sessionId() : Promise.resolve(null)),
  on: (key) => (client ? client.on(key) : (warn(), false)),
  version: (key) => (client ? client.version(key) : (warn(), "original")),
  seen: (key) => (client ? client.seen(key) : warn()),
  testsReady: (wait) => (client ? client.testsReady(wait) : Promise.resolve(warn())),
  onTestsChange: (listener) => (client ? client.onTestsChange(listener) : (warn(), () => {})),
  getForm: (id) => (client ? client.getForm(id) : Promise.resolve((warn(), null))),
  sendAnswers: (id, answers, options) => (client ? client.sendAnswers(id, answers, options) : Promise.resolve((warn(), false))),
  /**
   * React Navigation: spread on the NavigationContainer to record each screen.
   *   <NavigationContainer ref={navigationRef} {...OpenRev.navigation(navigationRef)}>
   */
  navigation(navigationRef) {
    // Called again on every render, so the last screen is kept outside.
    const record = () => {
      const route = navigationRef.current?.getCurrentRoute?.() ?? navigationRef.getCurrentRoute?.();
      if (route && route.name !== screens.get(navigationRef)) {
        screens.set(navigationRef, route.name);
        OpenRev.screen(route.name);
      }
    };
    return { onReady: record, onStateChange: record };
  },
};

/** Whether a flag is on, in a component: it's drawn again when that changes. */
export const useFlag = (key) => useSyncExternalStore(OpenRev.onTestsChange, () => OpenRev.on(key));

/** The version of a test for the component that shows it. Whoever gets to see the component counts. */
export function useTest(key) {
  const version = useSyncExternalStore(OpenRev.onTestsChange, () => OpenRev.version(key));
  useEffect(() => void OpenRev.seen(key), [key, version]);
  return version;
}

/** A form in a sheet, for as long as your app renders it. */
export const OpenRevForm = createFormSheet(() => client, warn);

export default OpenRev;
