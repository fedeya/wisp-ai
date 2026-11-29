import { createRoot } from 'react-dom/client';
import UpdaterWindow from './components/updates/UpdaterWindow';
import { mountPoint } from './mount-point';
import './style.css';

createRoot(mountPoint()).render(<UpdaterWindow />);
