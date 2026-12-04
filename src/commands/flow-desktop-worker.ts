import { runDesktopGraph, type DesktopFlowCheckpoint } from '../services/desktop-flow.js';
import { runFlow, type FlowCheckpoint } from './desktop-legacy-flow.js';

type WorkerRequest = {
  task: string;
  root: string;
  workspace: string;
} & (
  { graph: unknown; resume?: DesktopFlowCheckpoint; browserMcpUrl?: string } |
  { resume?: FlowCheckpoint; priorPatches?: Array<{ path: string; head: string }> }
);

function checkpoint(state: FlowCheckpoint | DesktopFlowCheckpoint, details?: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onDisconnect = () => {
      process.off('message', onAnswer);
      reject(new Error('A janela se desconectou antes de confirmar o checkpoint.'));
    };
    const onAnswer = (message: { pause: boolean }) => {
      process.off('disconnect', onDisconnect);
      resolve(message.pause !== false);
    };
    if (!process.send || !process.connected) {
      reject(new Error('Não há uma janela conectada para salvar o checkpoint.'));
      return;
    }
    process.once('disconnect', onDisconnect);
    process.once('message', onAnswer);
    process.send({ type: 'checkpoint', state, details });
  });
}

process.once('message', async (request: WorkerRequest) => {
  try {
    const result = 'graph' in request
      ? await runDesktopGraph(request, { checkpoint })
      : await runFlow(request.task, { root: request.root }, {
        workspace: request.workspace,
        resume: request.resume,
        priorPatches: request.priorPatches,
        checkpoint
      });
    if (process.connected) process.send?.({ type: 'result', result });
  } catch (error) {
    if (process.connected) process.send?.({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (process.connected) process.disconnect?.();
  }
});
