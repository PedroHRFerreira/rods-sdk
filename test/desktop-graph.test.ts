import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultDesktopGraph, normalizeDesktopGraph, validateDesktopGraph } from '../src/services/desktop-graph.js';

test('desktop graph accepts a sequential approval path and dedicated correction agents', () => {
  const graph = createDefaultDesktopGraph();
  assert.deepEqual(validateDesktopGraph(graph), graph);
  graph.nodes.push({
    id: 'repair', kind: 'develop', title: 'Corrigir', agent: 'claude', position: [260, 260],
    instructions: 'Trate os pontos reprovados na tentativa anterior.'
  });
  graph.edges.find((edge) => edge.outcome === 'rejected')!.to = 'repair';
  graph.edges.push({ id: 'repair-done', from: 'repair', outcome: 'done', to: 'test' });
  assert.deepEqual(validateDesktopGraph(graph), graph);

  const noTests = createDefaultDesktopGraph();
  noTests.nodes = noTests.nodes.filter((node) => node.id !== 'test');
  noTests.edges = noTests.edges.filter((edge) => edge.from !== 'test');
  noTests.edges.find((edge) => edge.from === 'develop')!.to = 'review';
  assert.deepEqual(validateDesktopGraph(noTests), noTests);
});

test('desktop graph accepts incomplete drafts but refuses to execute them', () => {
  const graph = createDefaultDesktopGraph();
  graph.edges.pop();
  assert.deepEqual(normalizeDesktopGraph(graph), graph);
  assert.throws(() => validateDesktopGraph(graph), /Conecte todas as saídas/);
  assert.throws(() => normalizeDesktopGraph({ ...graph, maxCorrections: 21 }), /maxCorrections/);
});

test('desktop graph requires a distinct, valid connection per outcome', () => {
  const graph = createDefaultDesktopGraph();
  const edge = graph.edges[0];
  assert.throws(
    () => normalizeDesktopGraph({ ...graph, edges: [...graph.edges, { ...edge, id: 'duplicate' }] }),
    /apenas uma conexão/
  );
  edge.to = 'missing';
  assert.throws(() => normalizeDesktopGraph(graph), /dois cartões existentes/);
});

test('desktop graph rejects advancement cycles and unreviewed application', () => {
  const graph = createDefaultDesktopGraph();
  graph.edges.find((edge) => edge.outcome === 'approved')!.to = 'develop';
  assert.throws(() => validateDesktopGraph(graph), /ciclo de avanço/);
  graph.edges.find((edge) => edge.outcome === 'approved')!.to = 'apply';
  graph.edges.find((edge) => edge.outcome === 'passed')!.to = 'apply';
  assert.throws(() => validateDesktopGraph(graph), /aprovação da revisão/);
});

test('desktop graph requires a fresh validation after a correction when it has test cards', () => {
  const graph = createDefaultDesktopGraph();
  const rejection = graph.edges.find((edge) => edge.outcome === 'rejected')!;
  rejection.to = 'review';
  assert.throws(() => validateDesktopGraph(graph), /levar a um cartão de implementação/);
  graph.nodes.push({ id: 'repair', kind: 'develop', title: 'Corrigir', position: [260, 260] });
  rejection.to = 'repair';
  graph.edges.push({ id: 'repair-done', from: 'repair', outcome: 'done', to: 'review' });
  assert.throws(() => validateDesktopGraph(graph), /após a última implementação/);
});
