import OblectoSession from '../../Oblecto-Web/src/oblecto-client/src/OblectoSession.js'
import PlaybackController, { browserCapabilities } from '../../Oblecto-Web/src/playback/PlaybackController.js'
const video = document.querySelector('video')
const client = new OblectoSession(location.origin)
client.axios.defaults.headers.common.Authorization = `Bearer ${window.token}`
window.controller = new PlaybackController(client.sessions, state => {
  window.playbackState = { ...window.playbackState, ...state }
  document.querySelector('#error').textContent = window.playbackState.error || ''
})
window.start = async (quality = 'original', position = 0, forceHls = quality === 'auto') => {
  const session = await window.controller.open(1, { capabilities: browserCapabilities(video), forceHls, quality, position, subtitleMode: 'off' })
  if (session) window.controller.attach(video, true)
}
document.querySelector('#start').onclick = () => window.start()
document.querySelector('#stop').onclick = () => window.controller.stop()
window.ready = true
