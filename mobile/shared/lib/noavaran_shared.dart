import 'dart:convert';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

class NoavaranApi {
  NoavaranApi({this.token});
  static const String baseUrl = 'https://noavaranservice.ir/api/v1';
  final String? token;

  Map<String, String> get _headers => {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    if (token != null && token!.isNotEmpty) 'Authorization': 'Bearer $token',
  };

  Future<Map<String, dynamic>> get(String path) async {
    final response = await http.get(Uri.parse('$baseUrl$path'), headers: _headers);
    return _decode(response);
  }

  Future<Map<String, dynamic>> post(String path, Map<String, dynamic> body) async {
    final response = await http.post(Uri.parse('$baseUrl$path'),
      headers: _headers, body: jsonEncode(body));
    return _decode(response);
  }

  Future<Map<String, dynamic>> postMultipart(
    String path, Map<String, String> fields, List<http.MultipartFile> files,
  ) async {
    final request = http.MultipartRequest('POST', Uri.parse('$baseUrl$path'));
    request.headers['Accept'] = 'application/json';
    if (token != null && token!.isNotEmpty) request.headers['Authorization'] = 'Bearer $token';
    request.fields.addAll(fields);
    request.files.addAll(files);
    final streamed = await request.send();
    final response = await http.Response.fromStream(streamed);
    return _decode(response);
  }

  Map<String, dynamic> _decode(http.Response response) {
    Map<String, dynamic> data = {};
    try {
      final decoded = jsonDecode(utf8.decode(response.bodyBytes));
      if (decoded is Map<String, dynamic>) data = decoded;
    } catch (_) {}
    if (response.statusCode < 200 || response.statusCode >= 300 || data['ok'] == false) {
      throw Exception(data['error'] ?? 'ارتباط با سرور برقرار نشد (${response.statusCode})');
    }
    return data;
  }
}

class NoavaranSession {
  static const _storage = FlutterSecureStorage();
  static const _customerKey = 'noavaran_customer_token';
  static const _technicianKey = 'noavaran_technician_token';

  static Future<void> saveCustomer(String token) => _storage.write(key: _customerKey, value: token);
  static Future<String?> readCustomer() => _storage.read(key: _customerKey);
  static Future<void> clearCustomer() => _storage.delete(key: _customerKey);

  static Future<void> saveTechnician(String token) => _storage.write(key: _technicianKey, value: token);
  static Future<String?> readTechnician() => _storage.read(key: _technicianKey);
  static Future<void> clearTechnician() => _storage.delete(key: _technicianKey);
}
