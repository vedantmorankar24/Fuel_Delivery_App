const FUEL_TYPES = ['petrol', 'diesel'];

function validCoords(lat, lng) {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
  );
}

// PostGIS takes (longitude, latitude) - the opposite of what people say aloud.
const POINT = (lngParam, latParam) =>
  `ST_SetSRID(ST_MakePoint(${lngParam}::float8, ${latParam}::float8), 4326)::geography`;

module.exports = { FUEL_TYPES, validCoords, POINT };
