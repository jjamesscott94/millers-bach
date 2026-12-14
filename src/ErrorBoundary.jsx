import React from 'react'

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(err) {
    console.error(err)
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="card">
        <p>This screen hit bad data and couldn&rsquo;t be shown.</p>
        <button className="btn" onClick={() => this.setState({ failed: false })}>Try again</button>
      </div>
    )
  }
}
