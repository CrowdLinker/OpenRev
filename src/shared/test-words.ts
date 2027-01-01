/** What the dashboard says about a test, and apps that use the API as well. */

export interface Question {
  title: string;
  text: string;
  /** What the button that does it says. */
  button: string;
}

/** Who has a flag: "25% of visitors and 3 people". `share`: in hundredths of a percent. */
export function whoHas({ share, people = [] }: { share: number; people?: string[] }, visitors = "visitors"): string {
  const listed = people.length ? `${people.length} ${people.length === 1 ? "person" : "people"}` : "";
  return listed && !share ? listed : `${share / 100}% of ${visitors}${listed && ` and ${listed}`}`;
}

/** Before a flag is turned on. */
export const askToTurnOn = (flag: { share: number; people?: string[] }): Question => ({ title: "Turn the flag on", text: `Within about 90 seconds it's on for ${whoHas(flag, "your visitors")}.`, button: "Turn on" });

/** Before a flag is turned off, a test is stopped, or a version that everyone gets is taken back. */
export function askToStop(kind: "test" | "flag", status: string): Question {
  if (kind === "flag") return { title: "Turn the flag off", text: "Within about 90 seconds, nobody has it any more. A page that's open keeps it until it's loaded again.", button: "Turn off" };
  if (status === "kept") return { title: "Show the original again", text: "Everyone gets the original within about 90 seconds, unless you've built the new version into your website.", button: "Show the original" };
  return { title: "Stop the test", text: "It ends without a result, and can't go on later. If the numbers just look good or bad so far, let it run: that often changes, and a test that does clear harm stops by itself.", button: "Stop it" };
}

export interface Warned {
  verdict: string | null;
  problem: "split" | "wrong" | null;
  late: number;
  late_many: boolean;
  unwatched?: string;
  converting?: true;
}

/** What to know about a test's numbers, in sentences. */
export function warningsOf(report: Warned): string[] {
  return [
    // Once it's decided, the answer says so.
    ...(report.problem === "split" && report.verdict === null ? ["One version was counted for far more visitors than the other. Chance doesn't explain that, so the result can't be trusted. Often one version is slower, fails for some visitors, sends them back or isn't reported everywhere."] : []),
    ...(report.problem === "wrong" && report.verdict === null ? ["Some pages said they showed another version than the visitor should have had. Check how your website picks the version."] : []),
    ...(report.late_many ? [`In ${report.late.toLocaleString("en-US")} visits the versions came too late, so they saw the original and don't count. That's more than one in ten: the result says less about people with a slow connection.`] : []),
    ...(report.unwatched ? [`OpenRev can't open ${report.unwatched} itself, for example because of a firewall, or because its checks are off. When several visitors get an error there, the website's owners get an email, but nothing stops by itself. If the page leads somewhere else, OpenRev doesn't notice. Look at it now and then while visitors are sent there.`] : []),
    ...(report.converting ? ["Older payments are still being converted to your new currency, so there are no amounts yet."] : []),
  ];
}
