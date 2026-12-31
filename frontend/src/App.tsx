import { useEffect, lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from "react-router-dom";

const AdminLayout = lazy(() => import("./components/layout/AdminLayout"));
const AdminDashboard = lazy(() => import("./pages/admin/AdminDashboard"));
const AdminUsers = lazy(() => import("./pages/admin/AdminUsers"));
const AdminGroups = lazy(() => import("./pages/admin/AdminGroups"));
const AdminConfig = lazy(() => import("./pages/admin/AdminConfig"));
const AdminServiceKeys = lazy(() => import("./pages/admin/AdminServiceKeys"));
import { useAuthStore } from "@/store/authStore";

import PublicLayout from "@/components/layout/PublicLayout";
import AppLayout from "@/components/layout/AppLayout";

import Landing from "@/pages/Landing";
import Login from "@/pages/Login";
import Register from "@/pages/Register";
import JoinGroup from "@/pages/JoinGroup";
import Dashboard from "@/pages/Dashboard";
import GroupView from "@/pages/GroupView";
import AddExpense from "@/pages/AddExpense";
import EditExpense from "@/pages/EditExpense";
import GroupSettings from "@/pages/GroupSettings";
import GroupReports from "./pages/GroupReports";
import MemberAnalytics from "@/pages/MemberAnalytics";
import FundDetail from "@/pages/FundDetail";
import Profile from "@/pages/Profile";
import NotFound from "@/pages/NotFound";
import Privacy from "@/pages/Privacy";
import { DEEP_LINK_EVENT } from "@/native";
import FeedbackHost from "@/components/FeedbackHost";
import UpdatePrompt from "@/components/UpdatePrompt";

function RedirectIfAuth({ children }: { children: React.ReactNode }) {
  const { isAuthenticated } = useAuthStore();
  // Also check localStorage as a fast path — covers cases where
  // initialize() hasn't completed or getMe() is still in flight
  const hasToken = !!localStorage.getItem("access_token");
  if (isAuthenticated || hasToken) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuthStore();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface">
        <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}

function AppInitializer({ children }: { children: React.ReactNode }) {
  const { initialize, isLoading, initializationError } = useAuthStore();

  useEffect(() => {
    initialize();
  }, [initialize]);

  if (initializationError) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-surface p-6 text-center" role="alert">
        <p>Unable to connect. Your session is saved. Please try again.</p>
        <button type="button" className="rounded-xl bg-primary px-5 py-3 text-white" onClick={() => void initialize()}>
          Try again
        </button>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-surface">
        <div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return <>{children}</>;
}

/** Routes App Link opens (native app) through the client-side router. */
function DeepLinkHandler() {
  const navigate = useNavigate();
  useEffect(() => {
    function onDeepLink(e: Event) {
      navigate((e as CustomEvent<string>).detail);
    }
    window.addEventListener(DEEP_LINK_EVENT, onDeepLink);
    return () => window.removeEventListener(DEEP_LINK_EVENT, onDeepLink);
  }, [navigate]);
  return null;
}

export default function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <DeepLinkHandler />
      <FeedbackHost />
      <UpdatePrompt />
      {import.meta.env.VITE_DEPLOYMENT === "preview" && (
        <div role="status" className="bg-amber-100 text-amber-950 text-center text-sm px-4 py-2">
          Preview · Separate copy of your data. Changes here do not sync with the live app.
        </div>
      )}
      <AppInitializer>
        <Routes>
          {/* Public routes — redirect to dashboard if already logged in */}
          <Route element={<RedirectIfAuth><PublicLayout /></RedirectIfAuth>}>
            <Route path="/" element={<Landing />} />
            <Route path="/login" element={<Login />} />
            <Route path="/register" element={<Register />} />
          </Route>

          {/* Join route — handles auth internally (guest/login/register) */}
          <Route path="/join/:inviteCode" element={<JoinGroup />} />

          {/* Protected app routes */}
          <Route
            element={
              <RequireAuth>
                <AppLayout />
              </RequireAuth>
            }
          >
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/groups/:groupId" element={<GroupView />} />
            <Route path="/groups/:groupId/funds/:fundId" element={<FundDetail />} />
            <Route path="/groups/:groupId/add-expense" element={<AddExpense />} />
            <Route
              path="/groups/:groupId/expenses/:expenseId/edit"
              element={<EditExpense />}
            />
            <Route path="/groups/:groupId/settings" element={<GroupSettings />} />
            <Route path="/groups/:groupId/reports" element={<GroupReports />} />
            <Route path="/groups/:groupId/reports/member/:memberId" element={<MemberAnalytics />} />
            <Route path="/profile" element={<Profile />} />
          </Route>

          {/* Admin routes — separate layout */}
          <Route
            element={
              <RequireAuth>
                <Suspense fallback={<div className="min-h-screen flex items-center justify-center bg-surface"><div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div>}>
                  <AdminLayout />
                </Suspense>
              </RequireAuth>
            }
          >
            <Route path="/admin" element={<Suspense fallback={null}><AdminDashboard /></Suspense>} />
            <Route path="/admin/users" element={<Suspense fallback={null}><AdminUsers /></Suspense>} />
            <Route path="/admin/groups" element={<Suspense fallback={null}><AdminGroups /></Suspense>} />
            <Route path="/admin/config" element={<Suspense fallback={null}><AdminConfig /></Suspense>} />
            <Route path="/admin/service-keys" element={<Suspense fallback={null}><AdminServiceKeys /></Suspense>} />
          </Route>

          {/* 404 */}
          <Route path="/privacy" element={<Privacy />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </AppInitializer>
    </BrowserRouter>
  );
}
