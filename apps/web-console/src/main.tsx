import React from 'react';
import ReactDOM from 'react-dom/client';
import '@behavior-infra/design-tokens/geist.css';
import 'rrweb-player/dist/style.css';
import './styles.css';
import { App } from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
