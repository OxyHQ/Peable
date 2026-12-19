/**
 * The words of catalog review (ADR 0027 D11) — pending changes, their
 * approval and the setting that turns it on — in English and Spanish. Merged
 * into the catalogs in `i18n.ts`; `i18n.test.ts` checks both spell the same
 * keys with the same placeholders.
 */

export const CATALOG_REVIEW_EN: Readonly<Record<string, string>> = {
  'catalogReview.pending': 'Pending changes',
  'catalogReview.pendingIntro':
    'Changes to prices, to which products are on sale and to what products grant wait here until a second owner or admin approves them. Nothing is sold differently until then.',
  'catalogReview.proposedByYou': 'Proposed by you',
  'catalogReview.proposedBy': 'Proposed by {user}',
  'catalogReview.expires': 'Expires {date}',
  'catalogReview.approve': 'Approve',
  'catalogReview.reject': 'Reject',
  'catalogReview.ownChange': 'You proposed this change, so another owner or admin approves it.',
  'catalogReview.approved': 'Change approved and applied.',
  'catalogReview.rejected': 'Change rejected.',
  'catalogReview.sentForApproval':
    'Sent for approval. It applies once a second owner or admin approves it.',
  'catalogReview.productSentForApproval':
    'Product added. Its price was sent for approval and applies once a second owner or admin approves it.',
  'catalogReview.setting': 'Catalog review',
  'catalogReview.settingIntro':
    'When it is on, new prices, price changes and what a product grants apply only once a second owner or admin approves them here, and apps cannot change them through the API. Turning it off needs that approval too.',
  'catalogReview.settingLabel': "Require a second person's approval",
  'catalogReview.turnedOn': 'Catalog review is on.',
  'catalogReview.change.newPrice': 'New price {price} for {product}',
  'catalogReview.change.lookupKey': 'lookup key {key}',
  'catalogReview.change.lookupKeyMoved': 'takes over lookup key {key}',
  'catalogReview.change.lookupKeyCleared': 'lookup key removed',
  'catalogReview.change.createdArchived': 'archived',
  'catalogReview.change.archive': 'archive',
  'catalogReview.change.unarchive': 'unarchive',
  'catalogReview.change.price': 'Price {price}: {changes}',
  'catalogReview.change.product': 'Product {product}: {changes}',
  'catalogReview.change.defaultPrice': 'default price {price}',
  'catalogReview.change.defaultPriceCleared': 'no default price',
  'catalogReview.change.attach': 'Grant feature {feature} with {product}',
  'catalogReview.change.attachTerms': 'Grant feature {feature} with {product} ({terms})',
  'catalogReview.change.detach': 'Stop granting {attachment} with {product}',
  'catalogReview.change.archiveFeature':
    'Archive feature {feature} (withdraws it from every product)',
  'catalogReview.change.unarchiveFeature': 'Unarchive feature {feature}',
  'catalogReview.change.reviewOff': 'Turn off second-person approval of catalog changes',
};

export const CATALOG_REVIEW_ES: Readonly<Record<string, string>> = {
  'catalogReview.pending': 'Cambios pendientes',
  'catalogReview.pendingIntro':
    'Los cambios de precios, de qué productos están a la venta y de lo que otorgan los productos esperan aquí hasta que otra persona propietaria o administradora los apruebe. Hasta entonces no se vende nada de otra forma.',
  'catalogReview.proposedByYou': 'Propuesto por ti',
  'catalogReview.proposedBy': 'Propuesto por {user}',
  'catalogReview.expires': 'Caduca el {date}',
  'catalogReview.approve': 'Aprobar',
  'catalogReview.reject': 'Rechazar',
  'catalogReview.ownChange':
    'Has propuesto este cambio, así que lo aprueba otra persona propietaria o administradora.',
  'catalogReview.approved': 'Cambio aprobado y aplicado.',
  'catalogReview.rejected': 'Cambio rechazado.',
  'catalogReview.sentForApproval':
    'Enviado para aprobación. Se aplica cuando lo apruebe otra persona propietaria o administradora.',
  'catalogReview.productSentForApproval':
    'Producto añadido. Su precio se ha enviado para aprobación y se aplica cuando lo apruebe otra persona propietaria o administradora.',
  'catalogReview.setting': 'Revisión del catálogo',
  'catalogReview.settingIntro':
    'Si está activada, los precios nuevos, los cambios de precio y lo que otorga un producto solo se aplican cuando otra persona propietaria o administradora los aprueba aquí, y las apps no pueden cambiarlos por la API. Desactivarla también necesita esa aprobación.',
  'catalogReview.settingLabel': 'Exigir la aprobación de una segunda persona',
  'catalogReview.turnedOn': 'La revisión del catálogo está activada.',
  'catalogReview.change.newPrice': 'Precio nuevo {price} para {product}',
  'catalogReview.change.lookupKey': 'clave de búsqueda {key}',
  'catalogReview.change.lookupKeyMoved': 'toma la clave de búsqueda {key}',
  'catalogReview.change.lookupKeyCleared': 'clave de búsqueda eliminada',
  'catalogReview.change.createdArchived': 'archivado',
  'catalogReview.change.archive': 'archivar',
  'catalogReview.change.unarchive': 'desarchivar',
  'catalogReview.change.price': 'Precio {price}: {changes}',
  'catalogReview.change.product': 'Producto {product}: {changes}',
  'catalogReview.change.defaultPrice': 'precio por defecto {price}',
  'catalogReview.change.defaultPriceCleared': 'sin precio por defecto',
  'catalogReview.change.attach': 'Otorgar la función {feature} con {product}',
  'catalogReview.change.attachTerms': 'Otorgar la función {feature} con {product} ({terms})',
  'catalogReview.change.detach': 'Dejar de otorgar {attachment} con {product}',
  'catalogReview.change.archiveFeature':
    'Archivar la función {feature} (la retira de todos los productos)',
  'catalogReview.change.unarchiveFeature': 'Desarchivar la función {feature}',
  'catalogReview.change.reviewOff':
    'Desactivar la aprobación por una segunda persona de los cambios del catálogo',
};
