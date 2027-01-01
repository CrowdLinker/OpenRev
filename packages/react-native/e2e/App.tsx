// The app of the device tests: OpenRev set up as docs/tracking/mobile-apps.md says, with React Navigation, and a
// remote control for drive.mjs. create.sh puts it in a new React Native or Expo project.
import {
  CommonActions,
  createNavigationContainerRef,
  createNavigatorFactory,
  NavigationContainer,
  StackRouter,
  useNavigationBuilder,
} from "@react-navigation/native";
import OpenRev, { OpenRevForm, useFlag, useTest } from "openrev-react-native";
import { useEffect, useState } from "react";
import { AppState, Text, View } from "react-native";
import config from "./openrev.json";

// When the app started, and when it last went to the background and came back, by its own clock.
const times = { started: Date.now(), left: 0, back: 0 };
AppState.addEventListener("change", (state) => {
  if (state === "background") times.left = Date.now();
  else if (state === "active") times.back = Date.now();
});

OpenRev.init({
  host: config.host,
  websiteId: config.websiteId,
  appId: "com.example.openrev.sample",
  appVersion: "1.4.0",
  debug: true,
  // A simulator can't get either from Apple, and must carry on without.
  appleAds: true,
  applePostbacks: true,
});

/** The smallest navigator: shows the current screen, and needs no native code of its own. */
function Screens(props: any) {
  const { state, descriptors, NavigationContent } = useNavigationBuilder(StackRouter, props);
  return <NavigationContent>{descriptors[state.routes[state.index].key].render()}</NavigationContent>;
}
const Stack: any = createNavigatorFactory(Screens as any)();
const navigationRef = createNavigationContainerRef<any>();

const Page = ({ route }: any) => (
  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "white" }}>
    <Text style={{ fontSize: 28 }}>{route.name}</Text>
    <Text>{JSON.stringify(route.params ?? {})}</Text>
  </View>
);

/** What the component with the A/B test shows. */
let paywall: object | null = null;
let showPaywall = () => {};
/** The form that's open, and what came of the last one. */
let askForm = (_id: string | null) => {};
let formResult: string | null = null;
function Paywall() {
  const version = useTest("paywall");
  const books = useFlag("new-books");
  useEffect(() => void (paywall = { version, books }), [version, books]);
  return <Text>{`Paywall: ${version}, new books: ${books}`}</Text>;
}

let render = () => {};
const calls: Record<string, (...args: any[]) => unknown> = {
  visitorId: () => OpenRev.visitorId(),
  sessionId: () => OpenRev.sessionId(),
  screen: (name) => OpenRev.screen(name),
  track: (name, props) => OpenRev.track(name, props),
  identify: (user) => OpenRev.identify(user),
  payment: (hint) => OpenRev.payment(hint),
  optOut: (value) => OpenRev.optOut(value),
  setInstallReferrer: (referrer) => OpenRev.setInstallReferrer(referrer),
  navigate: (name, params) => navigationRef.navigate(name, params),
  setParams: (params) => navigationRef.dispatch(CommonActions.setParams(params)),
  render: () => render(),
  testsReady: () => OpenRev.testsReady(),
  version: (key) => OpenRev.version(key),
  showPaywall: () => showPaywall(),
  paywall: () => paywall,
  askForm: (id) => askForm(id),
  formResult: () => formResult,
  getForm: (id) => OpenRev.getForm(id),
  sendAnswers: (id, answers) => OpenRev.sendAnswers(id, answers),
  appState: () => AppState.currentState,
  times: () => times,
};

/** Asks the driver what to do next. Calls aren't waited for longer than a second: offline ones take their time. */
async function remoteControl() {
  const launch = String(Date.now());
  for (;;) {
    try {
      const next = await (await fetch(`${config.control}/next?launch=${launch}`)).json();
      if (!next.call) continue;
      let answer: object;
      try {
        const late = new Promise<void>((resolve) => setTimeout(resolve, 1000));
        answer = { value: await Promise.race([calls[next.call](...next.args), late]) };
      } catch (err) {
        answer = { error: String(err) };
      }
      await fetch(`${config.control}/done?id=${next.id}`, { method: "POST", body: JSON.stringify(answer) });
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
    }
  }
}

export default function App() {
  const [, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<string | null>(null);
  showPaywall = () => setOpen(true);
  askForm = (id) => {
    formResult = null;
    setForm(id);
  };
  render = () => setCount((n) => n + 1);
  useEffect(() => void remoteControl(), []);
  return (
    <NavigationContainer ref={navigationRef} {...OpenRev.navigation(navigationRef)}>
      <Stack.Navigator>
        <Stack.Screen name="Welcome" component={Page} />
        <Stack.Screen name="Library" component={Page} />
        <Stack.Screen name="Book" component={Page} />
      </Stack.Navigator>
      {open && <Paywall />}
      {form && (
        <OpenRevForm
          id={form}
          onDone={(result) => {
            formResult = result;
            setForm(null);
          }}
        />
      )}
    </NavigationContainer>
  );
}
