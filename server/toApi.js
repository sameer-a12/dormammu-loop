export function toApi(doc) {
  if (doc === null || doc === undefined) return doc;
  const { _id, __v, ...rest } = doc;
  return _id === undefined ? rest : { id: String(_id), ...rest };
}
