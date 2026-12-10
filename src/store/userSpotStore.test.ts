/**
 * What the pins' store reads back from the browser passes the rules of a pin made on the map.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { useUserSpotStore } from './userSpotStore';

const KEY = 'user-spot-store';
const save = (userSpots: unknown) => localStorage.setItem(KEY, JSON.stringify({ state: { userSpots }, version: 0 }));

afterEach(() => {
  localStorage.clear();
  useUserSpotStore.setState({ userSpots: [], selectedUserSpotId: null });
});

describe('userSpotStore, reading what is saved', () => {
  it('keeps the good pins and drops the ones a hand or a move put there', async () => {
    save([
      { id: 'user-good1', name: 'Mi cala', center: [-8.8, 42.2], sectorId: 'rias', createdAt: 5 },
      { id: 'user-far', name: 'Otro mar', center: [2.1, 41.4], sectorId: 'rias', createdAt: 5 },
      { id: 'user-good2', name: '<script>x</script>Punta', center: [-8.1, 42.3], sectorId: 'embalse', createdAt: 6, meteoOnly: true },
    ]);
    await useUserSpotStore.persist.rehydrate();
    const spots = useUserSpotStore.getState().userSpots;
    expect(spots.map((s) => s.id)).toEqual(['user-good1', 'user-good2']);
    expect(spots[1].name).not.toMatch(/</);
    expect(spots[1].meteoOnly).toBeUndefined();
  });

  it('something that is not a list leaves no pins, and the store still works', async () => {
    save({ hola: 1 });
    await useUserSpotStore.persist.rehydrate();
    expect(useUserSpotStore.getState().userSpots).toEqual([]);
    expect(useUserSpotStore.getState().addUserSpot(-8.8, 42.2, 'rias')).not.toBeNull();
  });
});
