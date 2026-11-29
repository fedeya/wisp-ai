import { afterEach, beforeEach, inject } from 'vitest';
import { useEvalBridge } from './harness.ts';

beforeEach(() => useEvalBridge(inject('evalBridge')));
afterEach(() => useEvalBridge(undefined));
