import React from 'react';
import ReactDOM from 'react-dom/client';
import { PerformanceProvider } from './components/pipelines/PerformanceSignals';
import App from './App';
import { registerServiceWorker } from './registerServiceWorker';
import { initTheme } from './theme';
import './styles/global.css';

initTheme();
registerServiceWorker();

const syncPageVisibility = () => {
  if (document.visibilityState === 'hidden') document.documentElement.dataset.pageHidden = 'true';
  else delete document.documentElement.dataset.pageHidden;
};
syncPageVisibility();
document.addEventListener('visibilitychange', syncPageVisibility);

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <PerformanceProvider><App /></PerformanceProvider>
  </React.StrictMode>
);
