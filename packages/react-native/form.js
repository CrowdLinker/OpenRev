// The sheet a form is shown in. Without JSX, as an app's bundler may not expect it in a package.
import { createElement as h, useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, Text, TextInput, useColorScheme, View } from "react-native";
import { answerOf, optionsOf, OTHER } from "./forms.js";

// The same card as on a website (src/shared/form-view.ts).
const LIGHT = { card: "#ffffff", text: "#18181b", minor: "#52525b", line: "#8a8a93", back: "#f4f4f5" };
const DARK = { card: "#1c1c1f", text: "#f4f4f5", minor: "#b0b0b8", line: "#7d7d87", back: "#2a2a2f" };
const THANKS_MS = 4000;

/** Makes <OpenRevForm>. `client` gives the client, or null before init(). */
export function createFormSheet(client, warn) {
  return function OpenRevForm({ id, onDone }) {
    const [form, setForm] = useState(null);
    const done = useRef(onDone);
    done.current = onDone;
    useEffect(() => {
      let gone = false;
      // Once, whatever happens: the app takes the component away then.
      const unavailable = (reason) => !gone && done.current?.(reason);
      if (!client()) {
        warn();
        unavailable("unavailable");
        return;
      }
      client()
        .showForm(id, () => !gone)
        .then(
          (result) => !gone && (result.form ? setForm(result.form) : unavailable(result.reason === "answered" ? "already-answered" : "unavailable")),
          () => unavailable("unavailable"),
        );
      return () => void (gone = true);
    }, [id]);
    return form?.id === id && h(Sheet, { key: form.id, form, send: (answers, completed) => client().sendAnswers(form.id, answers, { completed }), onDone: (result) => done.current?.(result) });
  };
}

function Sheet({ form, send, onDone }) {
  const system = useColorScheme();
  const [step, setStep] = useState(0);
  const given = useRef([]);
  const over = useRef(false);
  const { look, words, paint, questions } = form;
  const dark = look.theme === "dark" || (look.theme === "auto" && system === "dark");
  const [accent, area, ink] = dark ? paint.dark : paint.light;
  const color = { ...(dark ? DARK : LIGHT), accent, area, ink };
  const question = questions[step];

  const close = () => {
    if (over.current) return;
    over.current = true;
    if (question && given.current.length) send(given.current, false);
    onDone(question ? "closed" : "answered");
  };
  const next = (answer) => {
    if (answer) given.current = [...given.current, answer];
    if (step + 1 === questions.length) send(given.current, true);
    setStep(step + 1);
  };
  useEffect(() => {
    if (question) return;
    const timer = setTimeout(close, THANKS_MS);
    return () => clearTimeout(timer);
  }, [question]);

  return h(
    Modal,
    { visible: true, transparent: true, animationType: "slide", onRequestClose: close, statusBarTranslucent: true },
    h(
      KeyboardAvoidingView,
      { behavior: Platform.OS === "ios" ? "padding" : "height", style: { flex: 1, justifyContent: "flex-end", backgroundColor: "#00000080" } },
      h(
        View,
        { accessibilityViewIsModal: true, style: { maxHeight: "85%", width: "100%", maxWidth: 560, alignSelf: "center", backgroundColor: color.card, borderTopLeftRadius: 18, borderTopRightRadius: 18, overflow: "hidden", paddingBottom: Platform.OS === "ios" ? 24 : 32 } },
        questions.length > 1 &&
          question &&
          h(View, { accessible: true, accessibilityLabel: `${step + 1} / ${questions.length}`, style: { height: 4, backgroundColor: color.back } }, h(View, { style: { height: 4, width: `${((step + 1) / questions.length) * 100}%`, backgroundColor: color.area } })),
        question ? h(Question, { key: question.id, question, words, color, last: step + 1 === questions.length, onNext: next }) : h(Thanks, { text: words.thanks, color }),
        h(Pressable, { onPress: close, accessibilityRole: "button", accessibilityLabel: words.close, hitSlop: 8, style: { position: "absolute", top: 8, end: 8, width: 44, height: 44, alignItems: "center", justifyContent: "center" } }, h(Text, { style: { fontSize: 26, color: color.minor } }, "×")),
        look.credit && h(Text, { style: { textAlign: "center", fontSize: 14, color: color.minor, paddingBottom: 8 } }, "Made with OpenRev"),
      ),
    ),
  );
}

const Thanks = ({ text, color }) =>
  h(View, { accessible: true, accessibilityLiveRegion: "polite", style: { paddingVertical: 40, paddingHorizontal: 20, alignItems: "center", gap: 14 } }, h(Text, { style: { fontSize: 34, color: color.accent } }, "✓"), h(Text, { style: { fontSize: 16, fontWeight: "600", textAlign: "center", color: color.text } }, text));

function Question({ question, words, color, last, onNext }) {
  const [picked, setPicked] = useState([]);
  const [text, setText] = useState("");
  // Mixed once, not again with every tap.
  const [options] = useState(() => optionsOf(question, words.other));
  const many = question.type === "many";
  const answer = answerOf(question, picked, text);
  const toggle = (value) => setPicked(!many ? [value] : picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value]);
  const field = (long, label) =>
    h(TextInput, {
      value: text,
      onChangeText: setText,
      multiline: long,
      maxLength: 2000,
      accessibilityLabel: label,
      style: { borderWidth: 1, borderColor: color.line, borderRadius: 10, padding: 12, fontSize: 16, color: color.text, ...(long && { minHeight: 110, textAlignVertical: "top" }) },
    });
  const choice = (value, label, style, children) =>
    h(Pressable, { key: String(value), onPress: () => toggle(value), accessibilityRole: many ? "checkbox" : "radio", accessibilityLabel: label, accessibilityState: many ? { checked: picked.includes(value) } : { selected: picked.includes(value), checked: picked.includes(value) }, style }, children);

  let body;
  if (question.type === "short" || question.type === "long") body = field(question.type === "long", question.title);
  else if (question.type === "stars")
    body = h(View, { style: { flexDirection: "row", justifyContent: "center" } }, options.map((n) => choice(n, `${n} / 5`, { padding: 4 }, h(Text, { style: { fontSize: 38, color: n <= picked[0] ? color.accent : color.line } }, n <= picked[0] ? "★" : "☆"))));
  else if (question.type === "score")
    body = h(
      View,
      { style: { flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "center" } },
      options.map((n) => {
        const on = picked[0] === n;
        return choice(n, String(n), { width: 46, height: 46, borderRadius: 10, borderWidth: on ? 2 : 1, borderColor: on ? color.accent : color.line, backgroundColor: on ? color.area : "transparent", alignItems: "center", justifyContent: "center" }, h(Text, { style: { fontSize: 16, fontWeight: on ? "600" : "400", color: on ? color.ink : color.text } }, n));
      }),
    );
  else
    body = h(
      View,
      { style: { gap: 8 } },
      options.map((o) => {
        const on = picked.includes(o.id);
        return choice(
          o.id,
          o.label,
          { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 46, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, borderWidth: on ? 2 : 1, margin: on ? 0 : 1, borderColor: on ? color.accent : color.line },
          [
            h(View, { key: "mark", style: { width: 20, height: 20, borderRadius: many ? 5 : 10, borderWidth: 1.5, borderColor: on ? color.accent : color.line, alignItems: "center", justifyContent: "center" } }, on && h(View, { style: { width: 10, height: 10, borderRadius: many ? 2 : 5, backgroundColor: color.accent } })),
            h(Text, { key: "label", style: { flex: 1, fontSize: 16, color: color.text } }, o.label),
          ],
        );
      }),
      picked.includes(OTHER) && question.other && field(false, words.other),
    );

  return h(
    ScrollView,
    { keyboardShouldPersistTaps: "handled", contentContainerStyle: { padding: 20, gap: 14 } },
    h(Text, { accessibilityRole: "header", style: { fontSize: 18, lineHeight: 24, fontWeight: "600", color: color.text, paddingEnd: 36 } }, question.title),
    !!question.hint && h(Text, { style: { fontSize: 14, color: color.minor, marginTop: -8 } }, question.hint),
    body,
    !!(question.low || question.high) &&
      (question.type === "stars" || question.type === "score") &&
      h(View, { style: { flexDirection: "row", justifyContent: "space-between", gap: 12 } }, h(Text, { style: { flexShrink: 1, fontSize: 14, color: color.minor } }, question.low), h(Text, { style: { flexShrink: 1, fontSize: 14, color: color.minor } }, question.high)),
    h(
      View,
      { style: { flexDirection: "row", justifyContent: "flex-end", gap: 12 } },
      question.optional && h(Pressable, { onPress: () => onNext(null), accessibilityRole: "button", style: { minHeight: 46, paddingHorizontal: 18, justifyContent: "center" } }, h(Text, { style: { fontSize: 16, color: color.minor } }, words.skip)),
      h(
        Pressable,
        // Android would pale the text twice otherwise.
        { onPress: () => answer && onNext(answer), disabled: !answer, needsOffscreenAlphaCompositing: !answer, accessibilityRole: "button", accessibilityState: { disabled: !answer }, style: { flexGrow: 1, minHeight: 46, paddingHorizontal: 18, borderRadius: 10, backgroundColor: color.area, opacity: answer ? 1 : 0.45, alignItems: "center", justifyContent: "center" } },
        h(Text, { style: { fontSize: 16, fontWeight: "600", color: color.ink } }, last ? words.send : words.next),
      ),
    ),
  );
}
