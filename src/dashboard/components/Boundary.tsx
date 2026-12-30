import { Component, Suspense, type ReactNode } from "react";
import { renew } from "../lib/renew";
import { Button, Empty, Loading } from "./ui";

/**
 * When something in it can't be drawn or loaded, only this part is replaced by a few words, and not the whole page. After
 * an update of OpenRev the page is loaded again by itself instead, where that's safe (lib/renew.ts). `at`: the address,
 * where another one is another try.
 */
export class Boundary extends Component<{ at?: string; children: ReactNode }, { state: "fine" | "waiting" | "failed" }> {
  state = { state: "fine" as const };
  static getDerivedStateFromError = () => ({ state: "waiting" as const });

  // React has written the error to the console.
  async componentDidCatch(error: unknown) {
    if (!(await renew(error))) this.setState(({ state }) => (state === "waiting" ? { state: "failed" } : null));
  }

  componentDidUpdate(before: { at?: string }) {
    if (before.at !== this.props.at && (this.state.state as string) !== "fine") this.setState({ state: "fine" });
  }

  render() {
    const { state } = this.state as { state: "fine" | "waiting" | "failed" };
    if (state === "fine") return this.props.children;
    if (state === "waiting") return <Loading />;
    return (
      <Empty title="This part couldn't be loaded">
        OpenRev may have been updated while this page was open. Reloading the page helps then. Changes you haven't saved are lost.
        <div className="mt-3">
          <Button size="sm" onClick={() => location.reload()}>
            Reload
          </Button>
        </div>
      </Empty>
    );
  }
}

/** Around a part of a page that's loaded later: `fallback` until it's there. */
export const Later = ({ fallback, children }: { fallback: ReactNode; children: ReactNode }) => (
  <Boundary>
    <Suspense fallback={fallback}>{children}</Suspense>
  </Boundary>
);
