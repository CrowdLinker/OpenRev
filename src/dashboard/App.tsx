import { useEffect } from "react";
import { Redirect, Route, Switch, useLocation } from "wouter";
import { Boundary } from "./components/Boundary";
import { Shell } from "./components/Shell";
import { Loading } from "./components/ui";
import { api, useApi } from "./lib/api";
import { AuthContext } from "./lib/context";
import { clearProxyLoginGuard } from "./lib/proxy-auth";
import type { Instance, User } from "./lib/types";
import { AccountPage } from "./pages/Account";
import { ForgotPasswordPage, InvitePage, LoginPage, nextPath, ProxySignInPage, ResetPasswordPage, SignupPage } from "./pages/Auth";
import { AuthorizePage } from "./pages/Authorize";
import { NewSitePage } from "./pages/NewSite";
import { ReportPage } from "./pages/Report";
import { SharePage } from "./pages/Share";
import { SiteLayout } from "./pages/SiteLayout";
import { SitesPage } from "./pages/Sites";

/** Where to sign in. Someone who was connecting an assistant comes back to it, with everything the app sent along. */
const loginPath = (location: string) => (/^\/oauth\/authorize\/?$/i.test(location) ? `/login?next=${encodeURIComponent(location + window.location.search)}` : "/login");

export function App() {
  const [location] = useLocation();
  // For people without an account: it asks for nothing but the report, not even who is signed in.
  if (location.startsWith("/report/")) return <Route path="/report/:token?">{(params) => <ReportPage token={params.token ?? ""} />}</Route>;
  return <Main />;
}

function Main() {
  const instance = useApi<Instance>("/api/instance");
  const me = useApi<{ user: User | null }>("/api/auth/me");
  const [location] = useLocation();

  const proxy = instance.data?.proxyAuth;

  useEffect(() => {
    const onUnauthorized = () => {
      // With proxy sign-in, the next render shows ProxySignInPage, which goes to the proxy's login page.
      if (proxy) me.reload();
      // Signed out: the routes below go to the login page. Going there while `me` still has the person would send them
      // straight back here, again and again.
      else me.setData({ user: null });
    };
    window.addEventListener("openrev:unauthorized", onUnauthorized);
    return () => window.removeEventListener("openrev:unauthorized", onUnauthorized);
  }, [me, proxy]);

  const signedIn = !!me.data?.user;
  useEffect(() => {
    if (proxy && signedIn) clearProxyLoginGuard();
  }, [proxy, signedIn]);

  if (location.startsWith("/share/")) {
    return (
      <Switch>
        <Route path="/share/:token" nest>
          {(params) => <SharePage token={params.token} />}
        </Route>
      </Switch>
    );
  }

  if (!instance.data || (me.loading && !me.data)) return <Loading className="min-h-screen" />;
  const user = me.data?.user ?? null;
  const auth = {
    user,
    instance: instance.data,
    refresh: async () => {
      const [m, i] = await Promise.all([api<{ user: User | null }>("/api/auth/me"), api<Instance>("/api/instance")]);
      me.setData(m);
      instance.setData(i);
    },
  };

  const pages = (
    <Shell>
      <Boundary at={location}>
        <Switch>
          <Route path="/" component={SitesPage} />
          <Route path="/sites/new" component={NewSitePage} />
          <Route path="/account" component={AccountPage} />
          <Route path="/sites/:siteId" nest>
            {(p) => <SiteLayout siteId={p.siteId} />}
          </Route>
          <Route>
            <div className="py-20 text-center text-zinc-500">Page not found</div>
          </Route>
        </Switch>
      </Boundary>
    </Shell>
  );

  // With proxy sign-in the proxy's login page replaces OpenRev's own sign-in, sign-up, password and invitation pages.
  if (proxy) {
    return (
      <AuthContext.Provider value={auth}>
        {!user ? (
          <ProxySignInPage proxy={proxy} />
        ) : (
          <Switch>
            <Route path="/login">
              <Redirect to="/" />
            </Route>
            <Route path="/signup">
              <Redirect to="/" />
            </Route>
            <Route path="/forgot-password">
              <Redirect to="/" />
            </Route>
            <Route path="/reset-password">
              <Redirect to="/" />
            </Route>
            <Route path="/invite/:token">
              <Redirect to="/" />
            </Route>
            <Route path="/oauth/authorize" component={AuthorizePage} />
            <Route>{pages}</Route>
          </Switch>
        )}
      </AuthContext.Provider>
    );
  }

  return (
    <AuthContext.Provider value={auth}>
      <Switch>
        <Route path="/login">{user ? <Redirect to={nextPath()} replace /> : !instance.data.hasUsers ? <Redirect to="/signup" /> : <LoginPage />}</Route>
        <Route path="/signup">{user ? <Redirect to="/" /> : <SignupPage />}</Route>
        <Route path="/invite/:token">{(p) => <InvitePage token={p.token} />}</Route>
        <Route path="/forgot-password">{user ? <Redirect to="/" /> : <ForgotPasswordPage />}</Route>
        <Route path="/reset-password" component={ResetPasswordPage} />
        <Route path="/oauth/authorize">{user ? <AuthorizePage /> : <Redirect to={instance.data.hasUsers ? loginPath(location) : "/signup"} replace />}</Route>
        <Route>{!user ? <Redirect to={instance.data.hasUsers ? "/login" : "/signup"} /> : pages}</Route>
      </Switch>
    </AuthContext.Provider>
  );
}
