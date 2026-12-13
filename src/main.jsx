import React from 'react'
import { createRoot } from 'react-dom/client'
import { StoreProvider } from './lib/store.jsx'
import App from './App.jsx'
import './styles.css'

class ErrorBoundary extends React.Component {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(err) {
    console.error(err)
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="login">
        <header className="hero">
          <h1>Something went sideways</h1>
          <p>The scoreboard hit bad data. Reload to try again.</p>
        </header>
        <button className="btn primary" onClick={() => { localStorage.removeItem('mc_cache'); window.location.reload() }}>Reload</button>
      </div>
    )
  }
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <StoreProvider>
        <App />
      </StoreProvider>
    </ErrorBoundary>
  </React.StrictMode>
)
