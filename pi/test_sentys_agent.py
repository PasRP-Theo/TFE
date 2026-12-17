"""Tests de l'agent Pi : détection de mouvement et déroulement de la boucle principale.
Lancement : python3 -m unittest discover -s pi -p 'test_*.py'"""

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

# l'agent crée ses dossiers à l'import : ils ne doivent pas toucher /home
with mock.patch.object(Path, 'mkdir'):
    import sentys_agent as agent


def scene():
    """Pièce : dégradé, meuble et bruit de capteur."""
    rng = np.random.default_rng(1)
    img = np.tile(np.linspace(60, 140, 320), (240, 1))
    img[150:220, 20:110] = 90
    return img + rng.normal(0, 3, img.shape)


class ImagesDiffer(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)

    def differ(self, a, b):
        paths = []
        for name, img in (('a.jpg', a), ('b.jpg', b)):
            path = Path(self.dir.name) / name
            Image.fromarray(np.clip(img, 0, 255).astype(np.uint8)).save(path, quality=90)
            paths.append(path)
        return agent.images_differ(*paths)

    def test_scene_immobile(self):
        self.assertFalse(self.differ(scene(), scene()))

    def test_personne(self):
        b = scene()
        b[90:200, 180:220] = 20
        self.assertTrue(self.differ(scene(), b))

    def test_personne_eloignee(self):
        b = scene()
        b[100:150, 180:200] = 10
        self.assertTrue(self.differ(scene(), b))

    def test_luminosite_globale(self):
        self.assertFalse(self.differ(scene(), scene() + 40))

    def test_personne_pendant_un_changement_de_luminosite(self):
        b = scene() + 40
        b[90:200, 180:220] = 20
        self.assertTrue(self.differ(scene(), b))

    def test_lampe_allumee(self):
        self.assertFalse(self.differ(scene() * 0.15, scene() * 1.6))

    def test_points_disperses(self):
        b = scene()
        rng = np.random.default_rng(2)
        b[rng.integers(0, 240, 900), rng.integers(0, 320, 900)] = 255
        self.assertFalse(self.differ(scene(), b))


class Stop(Exception):
    """Interrompt la boucle infinie de l'agent."""


class MainLoop(unittest.TestCase):
    def run_agent(self, differences, statuses=(), wake=False, stop_after=200):
        """Déroule main() avec une horloge simulée ; renvoie les notifications envoyées."""
        self.clock = 1000.0
        self.stopped_at = None
        calls = []
        differences, statuses = iter(differences), iter(statuses)

        def sleep(seconds):
            self.clock += seconds
            if self.clock > 1000.0 + stop_after:
                raise Stop

        def stop_stream():
            self.stopped_at = self.clock - 1000.0
            raise Stop

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)

        def capture(path):
            path.write_bytes(b'x')
            return True

        patches = {
            'set_mediamtx': mock.DEFAULT, 'release_camera': mock.DEFAULT, 'announce': mock.DEFAULT,
            'fetch_remote_config': mock.DEFAULT,
        }
        with mock.patch.multiple(agent, **patches), \
             mock.patch.multiple(
                 agent, SNAPSHOT_DIR=Path(tmp.name), RECORD_DIR=Path(tmp.name),
                 server_reachable=lambda: True, get_local_ip=lambda: '10.0.0.9',
                 check_wake_signal=lambda: wake, capture_snapshot=capture,
                 images_differ=lambda a, b: next(differences, False),
                 check_stream_status=lambda: next(statuses, (False, None)),
                 start_stream=lambda: True, stop_stream=stop_stream,
                 notify_motion=lambda active, reason='motion': calls.append((active, reason))), \
             mock.patch.object(agent.time, 'time', lambda: self.clock), \
             mock.patch.object(agent.time, 'sleep', sleep):
            with self.assertRaises(Stop):
                agent.main()
        return calls

    def test_changement_isole_ignore(self):
        self.assertEqual(self.run_agent([True, False, True, False], stop_after=20), [])

    def test_mouvement_confirme(self):
        self.assertEqual(self.run_agent([True, True], stop_after=20), [(True, 'motion')])

    def test_start_n_est_pas_un_mouvement(self):
        self.assertEqual(self.run_agent([], wake=True, stop_after=20), [(True, 'wake')])

    def test_flux_coupe_apres_60s_sans_mouvement(self):
        self.run_agent([True, True])
        self.assertLess(self.stopped_at, 75)

    def test_flux_maintenu_tant_que_le_serveur_voit_du_mouvement(self):
        self.run_agent([True, True], statuses=[(False, 5.0)] * 50)  # ~100 s de présence
        self.assertGreater(self.stopped_at, 140)


class StreamStatus(unittest.TestCase):
    def status(self, payload):
        response = mock.Mock(status_code=200, json=lambda: payload)
        with mock.patch.object(agent.SERVER, 'get', return_value=response):
            return agent.check_stream_status()

    def test_reponses(self):
        self.assertEqual(self.status({'sleep': True, 'motionAgeSeconds': 4.2}), (True, 4.2))
        self.assertEqual(self.status({'sleep': False, 'motionAgeSeconds': None}), (False, None))
        self.assertEqual(self.status({'sleep': False}), (False, None))  # serveur antérieur

    def test_serveur_injoignable(self):
        with mock.patch.object(agent.SERVER, 'get', side_effect=OSError):
            self.assertEqual(agent.check_stream_status(), (False, None))


if __name__ == '__main__':
    unittest.main()
