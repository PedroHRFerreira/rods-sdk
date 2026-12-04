import { z } from 'zod';
import { AGENT_TARGET_IDS } from './adapters.js';

const kinds = ['develop', 'test', 'review', 'apply'] as const;
const outcomes = ['done', 'passed', 'failed', 'approved', 'rejected'] as const;

export type DesktopNodeKind = typeof kinds[number];
export type DesktopOutcome = typeof outcomes[number];

export const desktopOutcomes: Readonly<Record<DesktopNodeKind, readonly DesktopOutcome[]>> = {
  develop: ['done'],
  test: ['passed', 'failed'],
  review: ['approved', 'rejected'],
  apply: []
};

const id = z.string().max(80).regex(/^[a-zA-Z0-9_-]+$/);
const coordinate = z.number().finite().min(0).max(3000);
const materialFields = { id, title: z.string().trim().min(1).max(120) };
const textMaterialFields = {
  ...materialFields,
  text: z.string().trim().min(1).max(8000),
  skillId: z.never().optional()
};
const materialSchema = z.discriminatedUnion('kind', [
  z.object({ ...materialFields, kind: z.literal('skill'), skillId: id, text: z.never().optional() }),
  z.object({ ...textMaterialFields, kind: z.literal('context') }),
  z.object({ ...textMaterialFields, kind: z.literal('reminder') })
]);

const nodeSchema = z.object({
  id,
  kind: z.enum(kinds),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().max(240).optional(),
  color: z.string().regex(/^#[a-f0-9]{6}$/i).optional(),
  position: z.tuple([coordinate, coordinate]),
  agent: z.enum(AGENT_TARGET_IDS).optional(),
  instructions: z.string().trim().max(8000).optional(),
  materials: z.array(materialSchema).max(12).optional()
});

const edgeSchema = z.object({
  id,
  from: id,
  to: id,
  outcome: z.enum(outcomes)
});

const graphSchema = z.object({
  version: z.literal(1),
  start: z.union([id, z.literal('')]),
  nodes: z.array(nodeSchema).max(64),
  edges: z.array(edgeSchema).max(128),
  maxCorrections: z.number().int().min(0).max(20)
});

export type DesktopNode = z.infer<typeof nodeSchema>;
export type DesktopMaterial = z.infer<typeof materialSchema>;
export type DesktopEdge = z.infer<typeof edgeSchema>;
export type DesktopGraph = z.infer<typeof graphSchema>;

export function createDefaultDesktopGraph(): DesktopGraph {
  return {
    version: 1,
    start: 'develop',
    nodes: [
      { id: 'develop', kind: 'develop', title: 'Implementar', description: 'Código e correções', position: [30, 84] },
      { id: 'test', kind: 'test', title: 'Validar', description: 'Testes do projeto', position: [276, 84] },
      { id: 'review', kind: 'review', title: 'Revisar', description: 'Revisão e aprovação', position: [522, 84] },
      { id: 'apply', kind: 'apply', title: 'Aplicar', description: 'Entregar e avançar', position: [768, 84] }
    ],
    edges: [
      { id: 'develop-done', from: 'develop', outcome: 'done', to: 'test' },
      { id: 'test-passed', from: 'test', outcome: 'passed', to: 'review' },
      { id: 'test-failed', from: 'test', outcome: 'failed', to: 'develop' },
      { id: 'review-approved', from: 'review', outcome: 'approved', to: 'apply' },
      { id: 'review-rejected', from: 'review', outcome: 'rejected', to: 'develop' }
    ],
    maxCorrections: 2
  };
}

export function isDesktopCorrection(outcome: DesktopOutcome): boolean {
  return outcome === 'failed' || outcome === 'rejected';
}

export function normalizeDesktopGraph(input: unknown): DesktopGraph {
  const parsed = graphSchema.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path.join('.');
    throw new Error(field ? `Valor inválido no fluxo em ${field}.` : 'Formato de fluxo inválido.');
  }
  const graph = parsed.data;
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (nodes.size !== graph.nodes.length) throw new Error('Os cartões precisam ter identificadores distintos.');
  if (graph.start && !nodes.has(graph.start)) throw new Error('O cartão inicial não existe.');
  for (const node of graph.nodes) {
    if (!node.materials?.length) continue;
    if (node.kind !== 'develop' && node.kind !== 'review') {
      throw new Error(`Anexe materiais a um cartão com agente. Confira “${node.title}”.`);
    }
    if (new Set(node.materials.map((material) => material.id)).size !== node.materials.length) {
      throw new Error(`Os materiais do cartão “${node.title}” precisam ter identificadores distintos.`);
    }
  }

  const ids = new Set<string>();
  const outputs = new Set<string>();
  for (const edge of graph.edges) {
    const from = nodes.get(edge.from);
    if (!from || !nodes.has(edge.to)) throw new Error('Toda conexão precisa ligar dois cartões existentes.');
    if (!desktopOutcomes[from.kind].includes(edge.outcome)) {
      throw new Error(`A saída ${edge.outcome} não existe no cartão “${from.title}”.`);
    }
    const output = `${edge.from}:${edge.outcome}`;
    if (ids.has(edge.id) || outputs.has(output)) {
      throw new Error('Cada saída pode ter apenas uma conexão, com identificador próprio.');
    }
    ids.add(edge.id);
    outputs.add(output);
  }
  return graph;
}

export function validateDesktopGraph(input: unknown): DesktopGraph {
  const graph = normalizeDesktopGraph(input);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const first = nodes.get(graph.start);
  if (first?.kind !== 'develop') throw new Error('Escolha um cartão de implementação como início do fluxo.');

  const outgoing = new Map(graph.nodes.map((node) => [node.id, [] as DesktopEdge[]]));
  for (const edge of graph.edges) {
    if (isDesktopCorrection(edge.outcome) && nodes.get(edge.to)?.kind !== 'develop') {
      throw new Error('Uma falha de teste ou reprovação precisa levar a um cartão de implementação.');
    }
    outgoing.get(edge.from)!.push(edge);
  }

  for (const node of graph.nodes) {
    if (outgoing.get(node.id)!.length !== desktopOutcomes[node.kind].length) {
      throw new Error(`Conecte todas as saídas do cartão “${node.title}”.`);
    }
  }

  const checked = new Set<string>();
  const active = new Set<string>();
  function checkAdvancement(nodeId: string) {
    if (active.has(nodeId)) throw new Error('Existe um ciclo de avanço sem saída. Use a conexão de correção para repetir etapas.');
    if (checked.has(nodeId)) return;
    active.add(nodeId);
    for (const edge of outgoing.get(nodeId)!) {
      if (!isDesktopCorrection(edge.outcome)) checkAdvancement(edge.to);
    }
    active.delete(nodeId);
    checked.add(nodeId);
  }
  for (const node of graph.nodes) checkAdvancement(node.id);

  // Visit each card with the evidence carried by each distinct route.
  type Evidence = 'changes' | 'tested' | 'approved';
  const seen = new Set<string>();
  const reachable = new Set<string>();
  const includesTests = graph.nodes.some((node) => node.kind === 'test');
  const pending: Array<{ nodeId: string; evidence: Evidence }> = [{ nodeId: first.id, evidence: 'changes' }];
  while (pending.length) {
    const { nodeId, evidence } = pending.pop()!;
    const key = `${nodeId}:${evidence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    reachable.add(nodeId);

    const node = nodes.get(nodeId)!;
    if (node.kind === 'review' && includesTests && evidence === 'changes') {
      throw new Error(`O cartão “${node.title}” precisa receber uma validação aprovada após a última implementação.`);
    }
    if (node.kind === 'apply' && evidence !== 'approved') {
      throw new Error(`O cartão “${node.title}” precisa receber aprovação da revisão antes de aplicar.`);
    }
    for (const edge of outgoing.get(nodeId)!) {
      let next: Evidence = 'changes';
      if (edge.outcome === 'approved') next = 'approved';
      if (edge.outcome === 'passed') next = 'tested';
      pending.push({ nodeId: edge.to, evidence: next });
    }
  }

  const disconnected = graph.nodes.find((node) => !reachable.has(node.id));
  if (disconnected) throw new Error(`Conecte o cartão “${disconnected.title}” ao fluxo iniciado em “${first.title}”.`);
  if (!graph.nodes.some((node) => node.kind === 'apply')) throw new Error('O fluxo precisa terminar com uma aplicação.');
  return graph;
}
