import { BOUNDARY_CONTAINERS } from './assistantStackConstants';
import type {
  AssistantStackPortKey,
  AssistantUiServiceCard,
} from './types/assistantStack';

interface UiServiceDefinition {
  /** The compose service; its title comes from the container catalog. */
  id: string;
  description: string;
  portKey: AssistantStackPortKey;
  /** Path appended to origin (e.g. `/webui/` for LightRAG). */
  path: string;
}

/**
 * Product-home cards that open in the system browser.
 * Order matches the Phase 2 plan (no Hermes Dashboard).
 */
const UI_SERVICES: readonly UiServiceDefinition[] = [
  {
    id: 'hermes-webui',
    description: 'Chat with Hermes in the browser.',
    portKey: 'webui',
    path: '/',
  },
  {
    id: 'searxng',
    description: 'Local meta-search used by the assistant stack.',
    portKey: 'searxng',
    path: '/',
  },
  {
    id: 'lightrag',
    description: 'Knowledge graph and RAG WebUI.',
    portKey: 'lightrag',
    path: '/webui/',
  },
  {
    id: 'neo4j',
    description: 'Graph database browser for LightRAG.',
    portKey: 'neo4jHttp',
    path: '/',
  },
  {
    id: 'gpt-researcher',
    description: 'Deep web research API and UI.',
    portKey: 'gptResearcher',
    path: '/',
  },
  {
    id: 'n8n',
    description: 'Workflow automation.',
    portKey: 'n8n',
    path: '/',
  },
  {
    id: 'opencode',
    description: 'AI coding agent WebUI.',
    portKey: 'opencode',
    path: '/',
  },
];

/** Each UI service with its URL, from `urlFor` (main's stack endpoints). */
export function buildAssistantUiServiceCards(
  urlFor: (portKey: AssistantStackPortKey, path: string) => string
): AssistantUiServiceCard[] {
  return UI_SERVICES.map((service) => ({
    id: service.id,
    title: BOUNDARY_CONTAINERS.find((container) => container.composeService === service.id)?.title ?? service.id,
    description: service.description,
    portKey: service.portKey,
    path: service.path,
    url: urlFor(service.portKey, service.path.startsWith('/') ? service.path : `/${service.path}`),
  }));
}
