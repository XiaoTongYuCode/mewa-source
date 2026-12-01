import Tag from 'antd/es/tag';
import './bot-tag.css';

export function BotTag({ className }: { className?: string }) {
  return <Tag variant="filled" className={`bot-tag${className ? ` ${className}` : ''}`}>Bot</Tag>;
}
