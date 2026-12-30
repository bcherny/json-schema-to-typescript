import {movedTo} from './address'

/*
 * Runs on each page of the site, before the page is there.
 */

document.documentElement.classList.add('js')
const isFront = document.currentScript?.dataset['root'] === ''

function move() {
  const address = movedTo(location.href, isFront)
  if (address) {
    location.replace(address)
  }
}
move()
addEventListener('hashchange', move) // (a link that is pasted while the page is open)
