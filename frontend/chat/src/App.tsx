import { lazy, Suspense } from "react";
import { Navigate, RouterProvider, createMemoryRouter } from "react-router-dom";
import Layout from "./components/Layout";
import { SubmenuContextProvidersProvider } from "./context/SubmenuContextProviders";
import { VscThemeProvider } from "./context/VscTheme";
import ParallelListeners from "./hooks/ParallelListeners";
import ErrorPage from "./pages/error";
import Chat from "./pages/gui";
import { MainEditorProvider } from "./components/mainInput/TipTapEditor/MainEditorProvider";
import { ROUTES } from "./util/navigation";

const ConfigPage = lazy(() => import("./pages/config"));
const History = lazy(() => import("./pages/history"));
const Stats = lazy(() => import("./pages/stats"));
const Dashboard = lazy(() => import("./pages/dashboard"));
const ThemePage = lazy(() => import("./styles/ThemePage"));

const router = createMemoryRouter([
  {
    path: ROUTES.HOME,
    element: <Layout />,
    errorElement: <ErrorPage />,
    children: [
      {
        path: "/index.html",
        element: <Chat />,
      },
      {
        path: ROUTES.HOME,
        element: <Chat />,
      },
      {
        path: "/history",
        element: <History />,
      },
      {
        path: ROUTES.STATS,
        element: <Stats />,
      },
      {
        path: ROUTES.DASHBOARD,
        element: <Dashboard />,
      },
      {
        path: ROUTES.CONFIG,
        element: <ConfigPage />,
      },
      {
        path: ROUTES.THEME,
        element: <ThemePage />,
      },
      {
        path: "*",
        element: <Navigate to={ROUTES.HOME} replace />,
      },
    ],
  },
]);

/*
  ParallelListeners prevents entire app from rerendering on any change in the listeners,
  most of which interact with redux etc.
*/
function App() {
  return (
    <VscThemeProvider>
      <Suspense fallback={null}>
        <MainEditorProvider>
          <SubmenuContextProvidersProvider>
            <RouterProvider router={router} />
          </SubmenuContextProvidersProvider>
        </MainEditorProvider>
      </Suspense>
      <ParallelListeners />
    </VscThemeProvider>
  );
}

export default App;
