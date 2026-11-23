/**
 * The widget resources, served over `resources/read` as MCP Apps.
 *
 * MIME is `text/html;profile=mcp-app` and the URI scheme is `ui://`, both
 * required by the spec. Versioned in the URI so a client holding an old
 * reference keeps getting the page it expects.
 */
import { structureHtml } from './structure.ts';
import { designsHtml } from './designs.ts';

export interface UiResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
  html: () => string;
}

export const MIME = 'text/html;profile=mcp-app';

export const UI_RESOURCES: UiResource[] = [
  {
    uri: 'ui://seqdesign/designs/v1',
    name: 'design_pool',
    title: 'Design pool',
    description: 'Score distributions, a scatter of any two live metrics, and a sortable table of the designs in a job.',
    mimeType: MIME,
    html: designsHtml,
  },
  {
    uri: 'ui://seqdesign/structure/v1',
    name: 'structure_view',
    title: 'Structure',
    description: 'One design in 3D, with a clickable per-chain sequence and the cross-chain interface highlighted.',
    mimeType: MIME,
    html: structureHtml,
  },
];
