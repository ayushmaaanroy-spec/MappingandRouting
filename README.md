# Mapping and Routing

[![tests](https://github.com/ayushmaaanroy-spec/MappingandRouting/actions/workflows/tests.yml/badge.svg)](https://github.com/ayushmaaanroy-spec/MappingandRouting/actions/workflows/tests.yml)

A routing engine for OpenStreetMap data. It reads a raw `.osm.pbf` file, builds
a road graph and gives turn by turn directions. The biggest map it has been run
on is Ontario, where a query takes one to two milliseconds on average.

It's written in TypeScript with no npm packages. Node 24 runs the files directly,
so there is no build step.

![Route from Windsor to Toronto](web/ontario-route.png)

## Running it

Download an extract from [Geofabrik](https://download.geofabrik.de/) into `data/`.
Prince Edward Island is a good one to start with because it's only 11 MB. The
commands below assume it's saved as `data/pei.osm.pbf`.

```bash
npm test
node src/cli.ts scan   data/pei.osm.pbf       # what is in the file
node src/cli.ts build  data/pei.osm.pbf       # build the graph and cache it
node src/cli.ts ch     data/pei.osm.pbf       # contract the junction graph, check against Dijkstra
node src/cli.ts chturn data/pei.osm.pbf       # same for the turn graph
node src/cli.ts serve  data/pei.osm.pbf       # map viewer on port 8787
```

Ontario needs more memory:

```bash
node --max-old-space-size=14336 src/cli.ts build data/ontario-latest.osm.pbf
node --max-old-space-size=14336 src/cli.ts route data/ontario-latest.osm.pbf "42.3149,-83.0364" "43.6534,-79.3841"
node --max-old-space-size=14336 src/cli.ts bench data/ontario-latest.osm.pbf 300 1 6
```

In the viewer, click once for the start and again for the destination, or type
`lat, lon` into the boxes.

## How it works

1. `src/pbf` decodes the file (protobuf, zlib blobs, delta coded nodes).
2. `src/graph` keeps the roads a car can use, finds the junctions and builds the
   graph. It also turns OSM turn restrictions, bollards and locked gates into a
   list of banned turns.
3. `src/route/ch.ts` preprocesses the graph with contraction hierarchies.
4. `src/route/ch_turn.ts` answers queries and `src/route/instructions.ts` turns
   the result into directions.

`src/server.ts` and `web/index.html` are the viewer.

### Turn restrictions

A contraction hierarchy built on junctions can create shortcuts that go through
an illegal turn, since a junction doesn't know which road you came in on. To get
around that, the router uses a second graph where each vertex is a road segment
and each edge is a legal turn. Banned turns are left out of that graph, so the
contraction code didn't have to change.

### Reading the file

Ontario has about 133 million nodes, so creating an object for each one is slow.
The decoder reads straight from the byte array and reuses the same tag object.
IDs are plain numbers instead of BigInt. The largest OSM node ID is around
1.3e10, which fits in a double.

### Query speed

The first version of the contraction hierarchy was only 6x faster than Dijkstra
on PEI, even though it visited 236x fewer vertices. It was allocating and
clearing its arrays on every query. Now the arrays are reused and each search
marks its entries with a new ID. The same test on PEI is now 23x faster than
Dijkstra. The gap is much bigger on Ontario.

## Ontario results

The extract was 969 MB.

| | |
|---|---|
| routable ways | 1,012,868 |
| junctions | 1,348,256 |
| directed edges | 3,233,579 |
| road length | 316,623 km |
| graph memory | 99 MB |
| build time | 95 s |

Averages over random trips:

| | Dijkstra | contraction hierarchy |
|---|---|---|
| junction graph, vertices visited | 617,197 | 614 |
| junction graph, time | 300.4 ms | 1.03 ms |
| turn graph, vertices visited | 196,168 | 707 |
| turn graph, time | 137.1 ms | 1.52 ms |

The two graphs were tested on different trips (20 to 600 km for junctions, 2 to
30 km for turns), so their times can't be compared with each other. Preprocessing
takes 60 s for the junction graph and 544 s for the turn graph. Both are cached
in `data/`.

Windsor City Hall to Toronto City Hall is 369.0 km and 3h 43m. Google gives
roughly 370 km and 3h 40m.

Of the 13,242 usable turn restrictions in the file, 12,650 could be applied. The
rest are about roads that aren't in the graph, or it isn't clear which turn they
mean. On 300 random trips of 1 to 6 km they changed 16.1% of the routes. The
changed routes were 1.12% slower on average and 10.4% at worst.

## Tests

`npm test` runs on every push. `test/selftest.ts` writes a small `.osm.pbf` file
and reads it back. `test/routing.ts` checks a few routes worked out by hand, then
compares both hierarchies with Dijkstra on randomly generated towns.
`test/roads.ts` checks which roads and turns are kept from small hand made maps.
`test/directions.ts` checks the turn by turn text.
`test/points.ts` checks finding the nearest junction to a point.
`test/server.ts` checks which roads the viewer is sent.
`test/cache.ts` checks that saved files are rebuilt when the map changes or a save
was cut short.

The `ch` and `chturn` commands do the same comparison on a real map. On Ontario
the costs were identical for all 292 junction trips and all 296 turn trips that
had a route.

## Known gaps

- There is no address search, only coordinates.
- 1,230 turn restrictions are skipped because they go through a whole road
  instead of a single junction.
- Directions don't include lanes or the exit numbers of highways.
- The viewer guesses road type from speed, so the map looks patchy when zoomed
  out to the whole province.

Map data is from OpenStreetMap contributors under the ODbL.
