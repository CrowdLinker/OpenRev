import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useSite } from "../lib/context";
import { useTrackerBase } from "./InstallGuide";
import type { Site } from "../lib/types";
import { Button, CodeBlock, ErrorBox, Field, Section, Tabs } from "./ui";

const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs/tracking/";

type Step = "install" | "screens" | "links";
type Platform = "react-native" | "swift" | "android";
const PLATFORMS: { value: Platform; label: string; guide: string }[] = [
  { value: "react-native", label: "React Native", guide: "mobile-apps.md" },
  { value: "swift", label: "iOS & macOS", guide: "ios-and-mac.md" },
  { value: "android", label: "Android", guide: "android.md" },
];

/** Settings → Tracking code: the app ids allowed to send events, and the SDKs' setup. */
export function MobileAppsSettings({ site }: { site: Site }) {
  const { reloadSite } = useSite();
  const [ids, setIds] = useState((site.settings.appIds ?? []).join("\n"));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/sites/${site.id}`, { method: "PATCH", body: { settings: { appIds: ids.split(/[\s,]+/).filter(Boolean) } } });
      reloadSite();
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const [step, setStep] = useState<Step>("install");
  const [platform, setPlatform] = useState<Platform>("react-native");
  useEffect(() => setIds((site.settings.appIds ?? []).join("\n")), [site.settings.appIds]);
  const appId = site.settings.appIds?.[0] ?? "com.example.app";
  const trackerBase = useTrackerBase();

  const android: Record<"install" | "screens", string> = {
    install: `// settings.gradle.kts, under dependencyResolutionManagement → repositories
maven {
    url = uri("https://openrev.si/maven")
    content { includeGroup("io.github.crowdlinker") }
}

// app/build.gradle.kts, under dependencies
implementation("io.github.crowdlinker:openrev-android:0.1.0")

// Your Application class, named in AndroidManifest.xml
import android.app.Application
import io.github.crowdlinker.openrev.OpenRev

class ExampleApp : Application() {
    override fun onCreate() {
        super.onCreate()
        OpenRev.start(this, "${trackerBase}", "${site.id}")
    }
}`,
    screens: `// Jetpack Navigation in Compose: every screen is recorded
import io.github.crowdlinker.openrev.trackScreens

val navController = rememberNavController()
LaunchedEffect(navController) { navController.trackScreens() }

// Without it, in onResume or a LaunchedEffect
OpenRev.screen("Settings")

// Goals and users, as on the website
OpenRev.track("subscribed", mapOf("plan" to "pro"))
OpenRev.identify(userId = "usr_123", email = "jane@example.com")`,
  };
  const swift: Record<"install" | "screens", string> = {
    install: `// Xcode: File → Add Package Dependencies → https://github.com/CrowdLinker/OpenRev (branch main)
import OpenRev
import SwiftUI

@main
struct ExampleApp: App {
    init() {
        OpenRev.start(host: "${trackerBase}", websiteId: "${site.id}")
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .onOpenURL { OpenRev.handleURL($0) }  // links from the website
        }
    }
}`,
    screens: `// SwiftUI
SettingsView().openRevScreen("Settings")

// UIKit and AppKit, in viewDidAppear
OpenRev.screen("Settings")

// Goals and users, as on the website
OpenRev.track("subscribed", ["plan": "pro"])
OpenRev.identify(userId: "usr_123", email: "jane@example.com")`,
  };
  const reactNative: Record<Step, string> = {
    install: `npx expo install openrev-react-native @react-native-async-storage/async-storage react-native-get-random-values
# or: npm install openrev-react-native @react-native-async-storage/async-storage react-native-get-random-values
#     npx pod-install   (React Native before 0.81: the guide has the versions to install)

// App.tsx, once at startup
import OpenRev from "openrev-react-native";

OpenRev.init({
  host: "${trackerBase}",
  websiteId: "${site.id}",
  appId: "${appId}",
  appVersion: "1.0.0",
});`,
    screens: `// React Navigation: every screen is recorded
import { createNavigationContainerRef, NavigationContainer } from "@react-navigation/native";

const navigationRef = createNavigationContainerRef();
<NavigationContainer ref={navigationRef} {...OpenRev.navigation(navigationRef)}>

// Expo Router (app/_layout.tsx)
const pathname = usePathname();
useEffect(() => { OpenRev.screen(pathname); }, [pathname]);

// Goals and users, as on the website
OpenRev.track("subscribed", { plan: "pro" });
OpenRev.identify({ user_id: "usr_123", email: "jane@example.com" });`,
    links: `<!-- On the website: links into the app carry the visitor, so funnels and revenue span both -->
<a id="open-app" href="https://${site.domain}/app/open">Open the app</a>
<a id="get-android" href="https://play.google.com/store/apps/details?id=${appId}">Get it on Google Play</a>
<script>
  const ids = () => ({ _or_vid: openrev.visitorId(), _or_sid: openrev.sessionId() });
  document.getElementById("open-app").addEventListener("click", (e) => {
    const url = new URL(e.currentTarget.href);
    for (const [k, v] of Object.entries(ids())) url.searchParams.set(k, v);
    e.currentTarget.href = url;
  });
  // Google Play hands the referrer to the app after the install.
  document.getElementById("get-android").addEventListener("click", (e) => {
    const url = new URL(e.currentTarget.href);
    url.searchParams.set("referrer", new URLSearchParams(ids()).toString());
    e.currentTarget.href = url;
  });
</script>`,
  };

  const code = step === "links" || platform === "react-native" ? reactNative[step] : { swift, android }[platform][step];

  return (
    <Section
      title="Mobile apps"
      description={
        <>
          Track an iPhone, iPad, Mac, Android, React Native or Expo app on this website's dashboard, and follow visitors from the website into the app.{" "}
          <a className="text-brand-600 hover:underline" href={DOCS + PLATFORMS.find((p) => p.value === platform)!.guide} target="_blank" rel="noreferrer">
            App guide
          </a>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="App ids" help="The bundle id (iOS, macOS) and Android package name of each app, one per line. Events from other apps are ignored.">
          <textarea className="input min-h-[64px] font-mono text-xs" value={ids} onChange={(e) => setIds(e.target.value)} placeholder="com.example.app" />
        </Field>
        {!!error && <ErrorBox error={error} />}
        <Button variant="primary" loading={busy} onClick={save}>
          {saved ? "Saved" : "Save app ids"}
        </Button>
        <div className="space-y-3 pt-2">
          <Tabs tabs={PLATFORMS} value={platform} onChange={(v) => setPlatform(v as Platform)} />
          <Tabs
            tabs={[
              { value: "install", label: "Install" },
              { value: "screens", label: "Screens & goals" },
              { value: "links", label: "Website → app" },
            ]}
            value={step}
            onChange={(v) => setStep(v as Step)}
          />
          <CodeBlock code={code} />
        </div>
      </div>
    </Section>
  );
}
