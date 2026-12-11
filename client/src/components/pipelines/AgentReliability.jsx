import React from 'react';
import { agentReliabilityWords } from '../../utils/agentReliability';

/** One agent's lost-prompt phrase from `useAgentReliability`'s state; nothing while reading or for an agent not listed. */
export default function AgentReliability({ reliability, agentId }) {
  if (!reliability || !agentId) return null;
  if (reliability.error) return <span className="pipeline-item-meta">Reliability unavailable</span>;
  const row = reliability.rows.find(item => item.agentId === agentId);
  if (!row) return null;
  const { text, warning, title } = agentReliabilityWords(row);
  return <span className={`pipeline-item-meta${warning ? ' pipeline-reliability-warning' : ''}`} title={title}>{text}</span>;
}
