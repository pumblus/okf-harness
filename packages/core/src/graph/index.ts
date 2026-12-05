import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertSnapshotReadable,
  readWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import { analyzeOkfFile } from "../okf/document.js";
import { resolveOkfLinkTarget } from "../okf/links.js";
import { safeResolveWorkspacePath } from "../paths/index.js";

const GRAPH_WRITE_FAILED = "GRAPH_WRITE_FAILED" as const;

export class GraphWorkspaceError extends Error {
  constructor(
    message: string,
    readonly code: typeof GRAPH_WRITE_FAILED,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "GraphWorkspaceError";
  }
}

export type GraphNode = { id: string; path: string; title: string; type: string; tags: string[] };
export type GraphEdge = { from: string; to: string; kind: "link" | "citation" };
export type GraphIssue = { code: string; message: string; path?: string };
export type MissingGraphTarget = { from: string; target: string; path: string };
export type GraphBacklinksData = {
  generatedAt: string;
  workspaceRoot: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  backlinks: Record<string, string[]>;
  issues: GraphIssue[];
  missingTargets: MissingGraphTarget[];
};
export type BuildWorkspaceGraphOptions = { workspaceRoot: string; now?: Date };
export type BuildWorkspaceGraphResult = {
  workspaceRoot: string;
  report: { backlinksPath: string; htmlPath: string };
  stats: { nodes: number; conceptEdges: number; evidenceEdges: number; missingTargets: number };
  issues: GraphIssue[];
  missingTargets: MissingGraphTarget[];
};

export async function buildWorkspaceGraphData(
  options: BuildWorkspaceGraphOptions,
): Promise<GraphBacklinksData> {
  const snapshot = await readWorkspaceSnapshot(path.resolve(options.workspaceRoot));
  assertSnapshotReadable(snapshot);
  return buildWorkspaceGraphDataFromSnapshot(snapshot, options);
}

export async function buildWorkspaceGraphDataFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: { now?: Date | undefined } = {},
): Promise<GraphBacklinksData> {
  const files = snapshot.files.filter((f) => !f.isReserved);
  const nodes: GraphNode[] = files.map((f) => {
    const { view } = analyzeOkfFile(f);
    return {
      id: f.conceptId,
      path: f.workspacePath,
      title: view.title,
      type: view.type ?? "Unknown",
      tags: view.tags,
    };
  });
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edgeMap = new Map<string, GraphEdge>();
  const missingTargets: MissingGraphTarget[] = [];
  const issues: GraphIssue[] = [];

  for (const file of files) {
    const analyzed = analyzeOkfFile(file);
    const targets = [
      ...analyzed.bodyLinks.map((l) => ({ target: l.target, kind: "link" as const })),
      ...analyzed.bareRefs.map((r) => ({ target: r.target, kind: "citation" as const })),
    ];
    for (const item of targets) {
      const conceptId = resolveOkfLinkTarget(item.target, file.bundlePath);
      if (conceptId === undefined) continue;
      if (!nodeIds.has(conceptId)) {
        missingTargets.push({
          from: file.conceptId,
          target: item.target,
          path: file.workspacePath,
        });
        issues.push({
          code: "MISSING_TARGET",
          path: file.workspacePath,
          message: `Graph link target does not exist: ${item.target}`,
        });
        continue;
      }
      if (conceptId === file.conceptId) continue;
      const kind =
        item.kind === "citation" || conceptId.startsWith("references/") ? "citation" : "link";
      edgeMap.set(`${file.conceptId}\0${conceptId}\0${kind}`, {
        from: file.conceptId,
        to: conceptId,
        kind,
      });
    }
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) =>
      a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind),
  );
  const backlinks: Record<string, string[]> = {};
  for (const edge of edges) {
    const list = backlinks[edge.to] ?? [];
    list.push(edge.from);
    backlinks[edge.to] = list;
  }
  for (const list of Object.values(backlinks)) list.sort();

  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    workspaceRoot: snapshot.workspaceRoot,
    nodes,
    edges,
    backlinks,
    issues,
    missingTargets,
  };
}

export async function buildWorkspaceGraph(
  options: BuildWorkspaceGraphOptions,
): Promise<BuildWorkspaceGraphResult> {
  const data = await buildWorkspaceGraphData(options);
  const { workspaceRoot, nodes, edges, issues, missingTargets } = data;
  const backlinksPath = path.join(workspaceRoot, ".okfh/backlinks.json");
  const htmlPath = path.join(workspaceRoot, ".okfh/reports/graph.html");
  const [backlinks, html] = await Promise.all([
    safeResolveWorkspacePath(workspaceRoot, ".okfh/backlinks.json"),
    safeResolveWorkspacePath(workspaceRoot, ".okfh/reports/graph.html"),
  ]);
  try {
    await Promise.all([
      mkdir(path.dirname(backlinks.absolutePath), { recursive: true }),
      mkdir(path.dirname(html.absolutePath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(backlinks.absolutePath, `${JSON.stringify(data, null, 2)}\n`, "utf8"),
      writeFile(html.absolutePath, renderGraphHtml(data), "utf8"),
    ]);
  } catch (error) {
    throw new GraphWorkspaceError(
      error instanceof Error ? error.message : "Could not write graph artifacts.",
      GRAPH_WRITE_FAILED,
      { backlinksPath, htmlPath },
    );
  }
  return {
    workspaceRoot,
    report: { backlinksPath, htmlPath },
    stats: {
      nodes: nodes.length,
      conceptEdges: edges.filter((e) => e.kind === "link").length,
      evidenceEdges: edges.filter((e) => e.kind === "citation").length,
      missingTargets: missingTargets.length,
    },
    issues,
    missingTargets,
  };
}

function renderGraphHtml(data: GraphBacklinksData): string {
  const safeJson = JSON.stringify({
    nodes: data.nodes,
    edges: data.edges,
    issues: data.issues,
    missingTargets: data.missingTargets,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OKF Harness Graph</title>
<style>body{margin:0;font:14px system-ui,sans-serif;color:#172026;background:#f7f8f5}header{display:flex;gap:12px;align-items:center;padding:14px 18px;border-bottom:1px solid #d8ddd2;background:#fff}h1{font-size:16px;margin:0}input,select{font:inherit;padding:6px 8px;border:1px solid #bac3b4;border-radius:6px;background:#fff}main{display:grid;grid-template-columns:minmax(0,1fr) 320px;min-height:calc(100vh - 58px)}svg{width:100%;height:calc(100vh - 58px);background:#f7f8f5}aside{border-left:1px solid #d8ddd2;padding:16px;background:#fff;overflow:auto}.node{cursor:pointer}.edge{stroke:#83907b;stroke-width:1.4;opacity:.75}.node circle{fill:#2f6f73;stroke:#fff;stroke-width:2}.node.reference circle{fill:#8b5e34}.node text{paint-order:stroke;stroke:#f7f8f5;stroke-width:4;fill:#172026;font-size:12px}.muted{color:#667064}</style></head>
<body><header><h1>OKF Harness Graph</h1><input id="search" type="search" placeholder="Search nodes" aria-label="Search nodes"><select id="type" aria-label="Filter by type"><option value="">All types</option></select></header>
<main><svg id="graph" role="img" aria-label="OKF concept graph"></svg><aside id="details"><p class="muted">Select a node to inspect links and metadata.</p></aside></main>
<script>
const graph=${safeJson},svg=document.querySelector("#graph"),details=document.querySelector("#details"),search=document.querySelector("#search"),type=document.querySelector("#type"),esc=(v)=>String(v).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
for(const t of [...new Set(graph.nodes.map((n)=>n.type))].sort()){const o=document.createElement("option");o.value=o.textContent=t;type.appendChild(o);}
function render(){const q=search.value.trim().toLowerCase(),nodes=graph.nodes.filter((n)=>(!type.value||n.type===type.value)&&(!q||[n.id,n.title,n.path,n.type].join(" ").toLowerCase().includes(q))),ids=new Set(nodes.map((n)=>n.id)),w=svg.clientWidth||900,h=svg.clientHeight||620,r=Math.max(120,Math.min(w,h)*.34),pos=nodes.map((n,i)=>{const a=nodes.length<=1?0:(Math.PI*2*i)/nodes.length-Math.PI/2;return{...n,x:w/2+Math.cos(a)*r,y:h/2+Math.sin(a)*r};}),byId=new Map(pos.map((n)=>[n.id,n]));svg.replaceChildren();
for(const e of graph.edges){const f=byId.get(e.from),t=byId.get(e.to);if(!f||!t)continue;const l=document.createElementNS("http://www.w3.org/2000/svg","line");l.setAttribute("class","edge");l.setAttribute("x1",f.x);l.setAttribute("y1",f.y);l.setAttribute("x2",t.x);l.setAttribute("y2",t.y);svg.appendChild(l);}
for(const n of pos){const g=document.createElementNS("http://www.w3.org/2000/svg","g");g.setAttribute("class","node "+n.type.toLowerCase());g.onclick=()=>{const ls=(arr,k)=>arr.length?"<ul>"+arr.map((e)=>"<li>"+esc(e[k])+' <span class="muted">'+e.kind+"</span></li>").join("")+"</ul>":'<p class="muted">None</p>';details.innerHTML="<h2>"+esc(n.title)+"</h2><p><strong>Path:</strong> "+esc(n.path)+"</p><p><strong>Type:</strong> "+esc(n.type)+"</p><p><strong>Tags:</strong> "+esc(n.tags.join(", "))+"</p><h3>Outgoing</h3>"+ls(graph.edges.filter((e)=>e.from===n.id),"to")+"<h3>Backlinks</h3>"+ls(graph.edges.filter((e)=>e.to===n.id),"from");};const c=document.createElementNS("http://www.w3.org/2000/svg","circle");c.setAttribute("cx",n.x);c.setAttribute("cy",n.y);c.setAttribute("r","18");const tx=document.createElementNS("http://www.w3.org/2000/svg","text");tx.setAttribute("x",n.x+24);tx.setAttribute("y",n.y+4);tx.textContent=n.title;g.append(c,tx);svg.appendChild(g);}}
search.oninput=type.onchange=onresize=render;render();
</script></body></html>
`;
}
