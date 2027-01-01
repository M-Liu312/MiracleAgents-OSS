import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell } from './app/AppShell';
import { ProjectsPage } from './features/projects/ProjectsPage';
import { TeamPage } from './features/team/TeamPage';
import { AutomationsPage } from './features/automations/AutomationsPage';
import { CapabilitiesPage } from './features/capabilities/CapabilitiesPage';
import { ModelsPage } from './features/models/ModelsPage';
import { SettingsPage } from './features/settings/SettingsPage';
import './styles/app.css';
import './styles/workspace.css';
import './styles/overlays.css';
import { applyTheme, getStoredTheme } from './shared/theme';

applyTheme(getStoredTheme());

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false }
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <HashRouter>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="/" element={<Navigate to="/projects" replace />} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/team" element={<TeamPage />} />
            <Route path="/bots" element={<AutomationsPage />} />
            <Route path="/capabilities" element={<CapabilitiesPage />} />
            <Route path="/runs" element={<Navigate to="/team" replace />} />
            <Route path="/models" element={<ModelsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/projects" replace />} />
          </Route>
        </Routes>
      </HashRouter>
    </QueryClientProvider>
  </React.StrictMode>
);
