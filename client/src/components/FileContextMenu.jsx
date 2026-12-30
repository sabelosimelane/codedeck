import React from 'react';
import { Copy, FileText } from 'lucide-react';
import { copyText } from '../utils/copyText';
import ContextMenu from './ContextMenu';
import { useToast } from './ToastContext';

export default function FileContextMenu({ x, y, path, root, onClose }) {
  const { showToast } = useToast();
  const relativePath = path === root
    ? '.'
    : path.startsWith(root + '/') ? path.slice(root.length + 1) : path;

  return (
    <ContextMenu x={x} y={y} onClose={onClose} items={[
      { label: 'Copy relative path', icon: Copy, onSelect: () => copyText(relativePath, 'Path', showToast) },
      { label: 'Copy path', icon: FileText, onSelect: () => copyText(path, 'Path', showToast) },
    ]} />
  );
}
