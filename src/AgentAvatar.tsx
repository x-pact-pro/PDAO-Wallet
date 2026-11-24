import './AgentAvatar.css'

type AgentAvatarProps = {
  size?: number
  thinking?: boolean
}

export default function AgentAvatar({ size = 32, thinking = false }: AgentAvatarProps) {
  return (
    <span className="pdao-agent-avatar" aria-hidden="true" data-thinking={thinking || undefined}
      style={{ inlineSize: size, blockSize: size }}>
      <span className="pdao-agent-avatar__robot">
        <span className="pdao-agent-avatar__antenna" />
        <span className="pdao-agent-avatar__shell">
          <span className="pdao-agent-avatar__visor">
            <span className="pdao-agent-avatar__eyes" />
            <span className="pdao-agent-avatar__smile" />
          </span>
        </span>
      </span>
    </span>
  )
}
