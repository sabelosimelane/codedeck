import React from 'react';
import { Copy, ExternalLink, Eye, FileText } from 'lucide-react';
import { copyText } from '../utils/copyText';
import { openFilePreviewTab } from '../utils/fileActions';
import ContextMenu from './ContextMenu';
import { useToast } from './ToastContext';

export default function TerminalLinkMenu({ x, y, link, host, onOpen, onClose }) {
  const { showToast } = useToast();
  const copy = what => () => copyText(link.target, what, showToast);
  const items = {
    file: [
      { label: 'Open in editor', icon: FileText, onSelect: () => onOpen(link) },
      { label: 'Open preview', icon: Eye, onSelect: () => openFilePreviewTab(link.target, host) },
      { label: 'Copy path', icon: Copy, onSelect: copy('Path') },
    ],
    url: [
      { label: 'Open link', icon: ExternalLink, onSelect: () => onOpen(link) },
      { label: 'Copy link', icon: Copy, onSelect: copy('Link') },
    ],
    other: [{ label: 'Copy link', icon: Copy, onSelect: copy('Link') }],
  }[link.kind];
  return <ContextMenu x={x} y={y} items={items} onClose={onClose} />;
}
