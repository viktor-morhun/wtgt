import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initMe } from './me';
import { installRipples } from './ripple';
import './styles.css';
import './app.css';

installRipples();
// кто я: сервер узнаёт устройство по куке (или ставит новую), старые данные браузера — на сервер
void initMe();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
