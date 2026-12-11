"""
Punto de entrada WSGI para servidores gratuitos como PythonAnywhere (o Gunicorn).
Expone `application` listo para conectarse sin dependencias adicionales.
"""
import os
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from app import crear_wsgi_app

application = crear_wsgi_app()
