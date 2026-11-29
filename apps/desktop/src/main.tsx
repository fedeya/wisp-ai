import { createRoot } from 'react-dom/client';
import App, { createDesktopRouter } from './App';
import { mountPoint } from './mount-point';
import './style.css';

const router = createDesktopRouter();
createRoot(mountPoint()).render(<App router={router} />);
