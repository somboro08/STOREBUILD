import 'dart:math';
import 'api_services.dart';

/// Clé d'idempotence : identifie UNE intention de l'utilisateur. La renvoyer à l'identique après une coupure réseau ne peut jamais créer un second paiement.
String newIdemKey() {
  final r = Random.secure();
  return 'k${DateTime.now().microsecondsSinceEpoch}-${r.nextInt(1 << 31).toRadixString(36)}${r.nextInt(1 << 31).toRadixString(36)}';
}

/// Paiement en ligne et caisse marchande (voir docs/API_CONTRACT.md et whatstore-api/docs/PAYMENTS.md).
class PayApi {
  final ApiClient api;
  PayApi(this.api);

  Map<String, String> _k(String key) => {'Idempotency-Key': key};

  Future<Map<String, dynamic>> checkout({
    required String ref, required String network, required String phone, required bool delivery, String address = '',
    required List<Map<String, dynamic>> lines, required String key, bool confirmDuplicate = false,
  }) =>
      api.send('POST', '/v1/checkout', {'ref': ref, 'network': network, 'phone': phone, 'delivery': delivery, 'address': address, 'lines': lines, if (confirmDuplicate) 'confirmDuplicate': true}, _k(key));

  Future<Map<String, dynamic>> intent(String id) => api.send('GET', '/v1/payment-intents/$id');
  Future<Map<String, dynamic>> cancel(String id) => api.send('POST', '/v1/payment-intents/$id/cancel', {}, _k(newIdemKey()));

  Future<Map<String, dynamic>> merchant(String channelId) => api.send('GET', '/v1/merchants/$channelId');
  Future<Map<String, dynamic>> activate(String channelId, String legalName, String key) => api.send('POST', '/v1/merchants/$channelId/activate', {'legalName': legalName}, _k(key));
  Future<List<dynamic>> statement(String channelId) async => (await api.send('GET', '/v1/merchants/$channelId/statement'))['items'] as List? ?? [];
  Future<List<dynamic>> destinations(String channelId) async => (await api.send('GET', '/v1/merchants/$channelId/destinations'))['items'] as List? ?? [];
  Future<Map<String, dynamic>> addDestination(String channelId, Map<String, dynamic> body, String key) => api.send('POST', '/v1/merchants/$channelId/destinations', body, _k(key));
  Future<Map<String, dynamic>> verifyDestination(String channelId, String id, String code) => api.send('POST', '/v1/merchants/$channelId/destinations/$id/verify', {'code': code});
  Future<void> removeDestination(String channelId, String id) => api.send('DELETE', '/v1/merchants/$channelId/destinations/$id');
  Future<List<dynamic>> payouts(String channelId) async => (await api.send('GET', '/v1/merchants/$channelId/payouts'))['items'] as List? ?? [];
  Future<Map<String, dynamic>> requestPayout(String channelId, String destinationId, int amount, String key) => api.send('POST', '/v1/merchants/$channelId/payouts', {'destinationId': destinationId, 'amount': amount}, _k(key));
}
